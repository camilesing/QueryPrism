// Spec for the pure join fan-out verifier (semantic-layer plan M4).
import {
  judgeFanout,
  parseJoins,
  renderFanoutFeedback,
  verifyJoinFanout,
  type EvidencedJoin,
  type JoinSide,
} from './sql-join-fanout-verify';

const ENGINES = ['MySQL', 'PostgreSQL', 'SQLite'] as const;

describe('parseJoins', () => {
  it.each(ENGINES)(
    'parses a single-column equality JOIN under %s, aliases resolved',
    (engine) => {
      const p = parseJoins(
        'SELECT COUNT(*) FROM orders o JOIN customers c ON o.customer_id = c.id',
        engine,
      );
      expect(p.skipped).toBeUndefined();
      expect(p.aggregate).toBe(true);
      expect(p.pairs).toEqual([
        {
          left: { table: 'orders', column: 'customer_id' },
          right: { table: 'customers', column: 'id' },
        },
      ]);
    },
  );

  it('aggregate = an aggregate function OR a GROUP BY; a plain SELECT is not', () => {
    expect(
      parseJoins(
        'SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id',
        'MySQL',
      ).aggregate,
    ).toBe(false);
    expect(
      parseJoins(
        'SELECT o.region FROM orders o JOIN customers c ON o.customer_id = c.id GROUP BY o.region',
        'MySQL',
      ).aggregate,
    ).toBe(true);
    expect(
      parseJoins(
        'SELECT MAX(o.id) FROM orders o JOIN customers c ON o.customer_id = c.id',
        'MySQL',
      ).aggregate,
    ).toBe(true);
  });

  it('multi-column ON, inequalities and USING carry no single equality → no pair', () => {
    const multi = parseJoins(
      'SELECT COUNT(*) FROM orders o JOIN customers c ON o.customer_id = c.id AND o.region = c.region',
      'MySQL',
    );
    expect(multi.pairs).toEqual([]);
    expect(multi.aggregate).toBe(true);
    expect(
      parseJoins(
        'SELECT COUNT(*) FROM orders o JOIN customers c ON o.id > c.id',
        'MySQL',
      ).pairs,
    ).toEqual([]);
    expect(
      parseJoins(
        'SELECT COUNT(*) FROM orders JOIN customers USING (customer_id)',
        'MySQL',
      ).pairs,
    ).toEqual([]);
  });

  it('quoted identifiers resolve (ANSI double quotes under PostgreSQL)', () => {
    const p = parseJoins(
      'SELECT COUNT(*) FROM "orders" JOIN "customers" ON "orders"."customer_id" = "customers"."id"',
      'PostgreSQL',
    );
    expect(p.pairs).toEqual([
      {
        left: { table: 'orders', column: 'customer_id' },
        right: { table: 'customers', column: 'id' },
      },
    ]);
  });

  it('an unparsable statement or a non-SELECT is skipped', () => {
    expect(parseJoins('SELECT FROM WHERE', 'MySQL').skipped).toBe('unparsable');
    expect(parseJoins('UPDATE orders SET id = 1', 'MySQL').skipped).toBe(
      'unparsable',
    );
  });
});

describe('judgeFanout', () => {
  const pairs = [
    {
      left: { table: 'orders', column: 'region' },
      right: { table: 'customers', column: 'code' },
    },
  ];

  it('violates only when BOTH sides are false', () => {
    expect(judgeFanout(pairs, true, () => false)).toMatchObject({
      ok: false,
      checked: 1,
    });
    expect(
      judgeFanout(pairs, true, (s) => (s.table === 'orders' ? true : false)).ok,
    ).toBe(true);
    expect(
      judgeFanout(pairs, true, (s) => (s.table === 'orders' ? null : false)).ok,
    ).toBe(true);
    expect(judgeFanout(pairs, true, () => null).ok).toBe(true);
  });

  it('a non-aggregate query is never a violation', () => {
    expect(judgeFanout(pairs, false, () => false)).toEqual({
      ok: true,
      violations: [],
      checked: 0,
      skipped: 'not_aggregate',
    });
  });
});

describe('verifyJoinFanout', () => {
  it('judges the parsed pairs with the evidence keyed by table.column', () => {
    const joins: EvidencedJoin[] = [
      {
        left: { table: 'orders', column: 'region' },
        right: { table: 'customers', column: 'code' },
        leftKeyLike: false,
        rightKeyLike: false,
      },
    ];
    const bad = verifyJoinFanout({
      sql: 'SELECT COUNT(*) FROM orders o JOIN customers c ON o.region = c.code',
      engine: 'SQLite',
      joins,
    });
    expect(bad.ok).toBe(false);
    expect(bad.violations[0]).toEqual({
      left: { table: 'orders', column: 'region' },
      right: { table: 'customers', column: 'code' },
    });
    expect(
      verifyJoinFanout({
        sql: 'SELECT COUNT(*) FROM orders o JOIN customers c ON o.customer_id = c.id',
        engine: 'SQLite',
        joins,
      }).ok,
    ).toBe(true); // no evidence for the PK pair → unknown → pass
  });
});

describe('renderFanoutFeedback', () => {
  it('names the join, the inflation and the fix', () => {
    const side = (table: string, column: string): JoinSide => ({
      table,
      column,
    });
    const text = renderFanoutFeedback([
      { left: side('orders', 'region'), right: side('customers', 'code') },
    ]);
    expect(text).toContain('JOIN orders.region = customers.code');
    expect(text).toContain('inflates the row count');
    expect(text).toContain('aggregate customers by its join key');
  });
});
