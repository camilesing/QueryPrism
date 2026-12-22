// join-fanout-gate spec — per-side key evidence (PK / graph key side /
// sample) and the gate's verdict, against a stubbed sampler. The parser and
// the judgement rule are pinned by sql-join-fanout-verify.spec.
import { fanoutGateCheck } from './join-fanout-gate';

const TABLES = [
  {
    tableName: 'orders',
    fields: [
      { fieldName: 'id', isPrimaryKey: true },
      { fieldName: 'customer_id', isPrimaryKey: false },
      { fieldName: 'region', isPrimaryKey: false },
    ],
  },
  {
    tableName: 'customers',
    fields: [
      { fieldName: 'id', isPrimaryKey: true },
      { fieldName: 'code', isPrimaryKey: false },
    ],
  },
];
const EDGES = [
  {
    fromTable: 'orders',
    fromField: 'customer_id',
    toTable: 'customers',
    toField: 'id',
  },
];
const DUPES = Array.from({ length: 6 }, (_, i) => [
  i + 1,
  1,
  i % 2 === 0 ? 'east' : 'west',
]);
const UNIQUE = Array.from({ length: 6 }, (_, i) => [i + 1, 1, `r${i}`]);

function make(sampleOf: (t: string) => Promise<unknown[][] | null>) {
  return fanoutGateCheck({
    datasourceId: 1,
    engine: 'MySQL',
    sql: 'SELECT SUM(o.customer_id) FROM orders o JOIN customers c ON o.region = c.code',
    relationEdges: EDGES,
    tables: TABLES,
    sampleOf,
    userText: (v) =>
      `${v.left.table}.${v.left.column}=${v.right.table}.${v.right.column}`,
  });
}

describe('fanoutGateCheck', () => {
  it('a PK side is key-like without sampling; a PK-to-PK join never samples', async () => {
    const sampleOf = jest.fn().mockResolvedValue(null);
    const sql = 'SELECT COUNT(*) FROM orders o JOIN customers c ON o.id = c.id';
    await expect(
      fanoutGateCheck({
        datasourceId: 1,
        engine: 'MySQL',
        sql,
        relationEdges: [],
        tables: TABLES,
        sampleOf,
        userText: () => 'x',
      }),
    ).resolves.toBeNull();
    expect(sampleOf).not.toHaveBeenCalled();
  });

  it('the FK side of a saved edge is NOT key-like (it is the side that repeats) — only the key side is', async () => {
    // orders.customer_id → customers.id is a saved edge: customers.id is key-like
    // by PK; orders.customer_id is the FK side, so it is sampled (null here →
    // unknown → pass) exactly once.
    const sampleOf = jest.fn().mockResolvedValue(null);
    const sql =
      'SELECT COUNT(*) FROM orders o JOIN customers c ON o.customer_id = c.id';
    await expect(
      fanoutGateCheck({
        datasourceId: 1,
        engine: 'MySQL',
        sql,
        relationEdges: EDGES,
        tables: TABLES,
        sampleOf,
        userText: () => 'x',
      }),
    ).resolves.toBeNull();
    expect(sampleOf).toHaveBeenCalledTimes(1);
    expect(sampleOf).toHaveBeenCalledWith('orders');
  });

  it('a non-PK column that is the key side of a saved edge is key-like', async () => {
    // customers.code is no PK but is the toField of an edge → key-like, so a
    // duplicate sample on the other side alone is no violation.
    const edges = [
      {
        fromTable: 'orders',
        fromField: 'region',
        toTable: 'customers',
        toField: 'code',
      },
    ];
    const sampleOf = jest.fn(() => Promise.resolve(DUPES));
    await expect(
      fanoutGateCheck({
        datasourceId: 1,
        engine: 'MySQL',
        sql: 'SELECT COUNT(*) FROM orders o JOIN customers c ON o.region = c.code',
        relationEdges: edges,
        tables: TABLES,
        sampleOf,
        userText: () => 'x',
      }),
    ).resolves.toBeNull();
    expect(sampleOf).toHaveBeenCalledTimes(1); // orders.region only
  });

  it('both sides showing duplicates in the sample → violation, one sample per table', async () => {
    const sampleOf = jest.fn((t: string) =>
      Promise.resolve(
        t === 'orders'
          ? DUPES
          : [
              [1, 'c1'],
              [2, 'c1'],
              [3, 'c2'],
              [4, 'c2'],
              [5, 'c1'],
              [6, 'c2'],
            ],
      ),
    );
    const hit = await make(sampleOf);
    expect(hit).not.toBeNull();
    expect(hit?.violations).toEqual([
      {
        left: { table: 'orders', column: 'region' },
        right: { table: 'customers', column: 'code' },
      },
    ]);
    expect(hit?.cause).toBe('orders.region=customers.code');
    expect(hit?.error).toContain('inflates the row count');
    expect(sampleOf).toHaveBeenCalledTimes(2);
  });

  it('one side >= 95% unique in the sample passes', async () => {
    const sampleOf = (t: string) =>
      Promise.resolve(t === 'orders' ? UNIQUE : DUPES.slice(0, 2));
    await expect(make(sampleOf)).resolves.toBeNull();
  });

  it('no sample / too few non-null values / sampler error → unknown → pass', async () => {
    await expect(make(() => Promise.resolve(null))).resolves.toBeNull();
    await expect(
      make(() =>
        Promise.resolve([
          [1, 1, null],
          [2, 1, null],
        ]),
      ),
    ).resolves.toBeNull();
    await expect(
      make(() => Promise.reject(new Error('timeout'))),
    ).resolves.toBeNull();
  });

  it('a non-aggregate or pair-less statement is never sampled', async () => {
    const sampleOf = jest.fn().mockResolvedValue(DUPES);
    await expect(
      fanoutGateCheck({
        datasourceId: 1,
        engine: 'MySQL',
        sql: 'SELECT o.id FROM orders o JOIN customers c ON o.region = c.code',
        relationEdges: [],
        tables: TABLES,
        sampleOf,
        userText: () => 'x',
      }),
    ).resolves.toBeNull();
    await expect(
      fanoutGateCheck({
        datasourceId: 1,
        engine: 'MySQL',
        sql: 'SELECT COUNT(*) FROM orders',
        relationEdges: [],
        tables: TABLES,
        sampleOf,
        userText: () => 'x',
      }),
    ).resolves.toBeNull();
    expect(sampleOf).not.toHaveBeenCalled();
  });
});
