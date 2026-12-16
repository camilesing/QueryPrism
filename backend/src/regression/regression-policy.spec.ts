// regression-policy unit tests — the comparison math is the core of the M6
// suite; every direction/threshold must be pinned.
import {
  buildVerifySql,
  compareCase,
  detectNumericColumns,
  parseVerifyResult,
  sqlTextHash,
  deltaPct,
} from './regression-policy';

describe('deltaPct', () => {
  const CASES: ReadonlyArray<[base: number, current: number, pct: number]> = [
    // identical values
    [100, 100, 0],
    // relative growth against the base, signed
    [100, 150, 50],
    [200, 100, -50],
    // 0 → positive is +100 (something out of nothing)
    [0, 5, 100],
    [0, 0, 0],
    // |base| so negative bases still give signed percentages
    [-100, -150, -50],
  ];

  it.each(CASES)('deltaPct(%d → %d) = %d', (base, current, pct) => {
    expect(deltaPct(base, current)).toBe(pct);
  });
});

describe('compareCase', () => {
  const base = { rowCount: 100, sums: { amount: 1000, qty: 50 } };

  it('passes when everything is within tolerance', () => {
    const d = compareCase(
      base,
      { rowCount: 105, sums: { amount: 1040, qty: 48 } },
      10,
    );
    expect(d.reasons).toEqual([]);
    expect(d.rowCountPct).toBe(5);
    expect(d.sums.amount).toBe(4);
    expect(d.sums.qty).toBe(-4);
  });

  it('flags row-count inflation beyond tolerance (join fan-out)', () => {
    const d = compareCase(
      base,
      { rowCount: 250, sums: { amount: 1010, qty: 50 } },
      10,
    );
    expect(d.reasons).toContain('row_count_inflated');
    expect(d.reasons).not.toContain('row_count_shrunk');
  });

  it('flags sum inflation beyond tolerance (widened caliber)', () => {
    const d = compareCase(
      base,
      { rowCount: 100, sums: { amount: 1500, qty: 50 } },
      10,
    );
    expect(d.reasons).toContain('sum_inflated:amount');
  });

  it('records shrunk direction without calling it inflated', () => {
    const d = compareCase(
      base,
      { rowCount: 50, sums: { amount: 500, qty: 50 } },
      10,
    );
    expect(d.reasons).toContain('row_count_shrunk');
    expect(d.reasons).toContain('sum_shrunk:amount');
  });

  it('flags schema changes in both directions', () => {
    const d = compareCase(
      base,
      { rowCount: 100, sums: { amount: 1000, extra: 3 } },
      10,
    );
    expect(d.reasons).toContain('schema_changed');
    expect(d.newColumns).toEqual(['extra']);
    const d2 = compareCase(base, { rowCount: 100, sums: { amount: 1000 } }, 10);
    expect(d2.reasons).toContain('schema_changed');
    expect(d2.missingColumns).toEqual(['qty']);
  });

  // --- LLM alias drift (rename bijection) --------------------------------
  // The generated SQL is LLM-produced: the same question can alias the same
  // aggregate `visit_cnt` / `visit_count` / `订单量` across runs. A pure
  // rename is NOT a schema change — the values still compare.

  it('a pure column rename passes and is recorded in renamedColumns', () => {
    const d = compareCase(
      base,
      { rowCount: 100, sums: { amount_total: 1000, quantity: 50 } },
      10,
    );
    expect(d.reasons).toEqual([]);
    expect(d.newColumns).toEqual([]);
    expect(d.missingColumns).toEqual([]);
    expect(d.renamedColumns).toContainEqual({
      from: 'amount',
      to: 'amount_total',
    });
    expect(d.renamedColumns).toContainEqual({ from: 'qty', to: 'quantity' });
    // deltas are keyed by the BASELINE name (the reference identity)
    expect(d.sums.amount).toBe(0);
    expect(d.sums.qty).toBe(0);
  });

  it('a rename riding on beyond-tolerance drift still flags (schema_changed)', () => {
    // With drift beyond tolerance the pairing cannot tell a rename from a
    // swapped column — it stays loud, just with the coarser reason.
    const d = compareCase(
      { rowCount: 7, sums: { visit_cnt: 200 } },
      { rowCount: 7, sums: { visit_count: 242 } },
      5,
    );
    expect(d.reasons).toContain('schema_changed');
    expect(d.reasons).not.toContain('sum_inflated:visit_cnt');
    expect(d.newColumns).toEqual(['visit_count']);
    expect(d.missingColumns).toEqual(['visit_cnt']);
    expect(d.renamedColumns).toEqual([]);
  });

  it('a rename plus within-tolerance data refresh passes and records the rename', () => {
    // Same as above but the drift is inside the tolerance — exactly what a
    // pass looks like had the alias stayed stable.
    const d = compareCase(
      { rowCount: 7, sums: { visit_cnt: 200 } },
      { rowCount: 7, sums: { visit_count: 206 } },
      5,
    );
    expect(d.reasons).toEqual([]);
    expect(d.renamedColumns).toEqual([
      { from: 'visit_cnt', to: 'visit_count' },
    ]);
    expect(d.sums.visit_cnt).toBeCloseTo(3, 6);
  });

  it('a rename plus column reorder is rescued by unique-value pairing', () => {
    // Same columns, same values, different names AND different order.
    const d = compareCase(
      { rowCount: 1, sums: { amount: 1000, qty: 50 } },
      { rowCount: 1, sums: { quantity: 50, amount_total: 1000 } },
      10,
    );
    expect(d.reasons).toEqual([]);
    expect(d.renamedColumns).toContainEqual({
      from: 'amount',
      to: 'amount_total',
    });
    expect(d.renamedColumns).toContainEqual({ from: 'qty', to: 'quantity' });
  });

  it('duplicate-valued renames are ambiguous and stay flagged', () => {
    // Both unmatched columns sum to 100 — the value relation is not unique,
    // so no pairing happens and schema_changed stays loud (known limitation).
    const d = compareCase(
      { rowCount: 2, sums: { a: 100, b: 100 } },
      { rowCount: 2, sums: { a2: 100, b2: 100 } },
      10,
    );
    expect(d.reasons).toContain('schema_changed');
    expect(d.renamedColumns).toEqual([]);
  });

  it('a rename combined with an added column reports only the real addition', () => {
    // The renamed column still pairs across the count mismatch; the genuinely
    // new column keeps schema_changed loud.
    const d = compareCase(
      { rowCount: 100, sums: { amount: 1000 } },
      { rowCount: 100, sums: { amount_total: 1000, extra: 3 } },
      10,
    );
    expect(d.reasons).toEqual(['schema_changed']);
    expect(d.newColumns).toEqual(['extra']);
    expect(d.missingColumns).toEqual([]);
    expect(d.renamedColumns).toEqual([{ from: 'amount', to: 'amount_total' }]);
  });

  it('keeps flagging when current sums are empty against a summed baseline', () => {
    // The runner's SUM-probe degradation path (numericCols=[] → sums {})
    // must stay loud, not be rescued by rename pairing.
    const d = compareCase(base, { rowCount: 100, sums: {} }, 10);
    expect(d.reasons).toContain('schema_changed');
    expect(d.missingColumns).toEqual(['amount', 'qty']);
  });

  it('zero tolerance flags any nonzero drift', () => {
    const d = compareCase(
      base,
      { rowCount: 101, sums: { amount: 1000, qty: 50 } },
      0,
    );
    expect(d.reasons).toContain('row_count_inflated');
  });
});

describe('buildVerifySql', () => {
  it('wraps the SQL with COUNT and positional SUM aliases', () => {
    expect(buildVerifySql('SELECT a, b FROM t', ['b'], 'postgres')).toBe(
      'SELECT COUNT(*) AS "__cnt", SUM("b") AS "__s0" FROM (SELECT a, b FROM t) AS "__reg_sub"',
    );
  });

  it('quotes mysql identifiers with backticks', () => {
    expect(buildVerifySql('SELECT `o`.a FROM o', ['a'], 'mysql')).toContain(
      'SUM(`a`) AS "__s0"',
    );
  });

  it('works with no numeric columns (row count only)', () => {
    expect(buildVerifySql('SELECT a FROM t', [], 'sqlite')).toBe(
      'SELECT COUNT(*) AS "__cnt" FROM (SELECT a FROM t) AS "__reg_sub"',
    );
  });

  it('escapes embedded double quotes in identifiers', () => {
    const sql = buildVerifySql('SELECT 1', ['we"ird'], 'postgres');
    expect(sql).toContain('SUM("we""ird")');
  });

  it('escapes backticks for mysql and normalizes the engine alias', () => {
    expect(buildVerifySql('SELECT 1', ['we`ird'], 'MySQL')).toContain(
      'SUM(`we``ird`)',
    );
  });

  it('strips the generated outer LIMIT before aggregating', () => {
    const sql = buildVerifySql('SELECT a FROM t LIMIT 1000', [], 'postgres');
    expect(sql).not.toContain('LIMIT');
    expect(sql).toContain('SELECT COUNT(*) AS "__cnt"');
    expect(sql).toContain('SELECT a FROM "t"');
  });

  it('keeps a LIMIT inside a subquery while stripping the outer one', () => {
    const sql = buildVerifySql(
      'SELECT a FROM (SELECT a FROM t LIMIT 5) s LIMIT 1000',
      [],
      'postgres',
    );
    expect(sql).toContain('LIMIT 5');
    expect(sql).not.toContain('LIMIT 1000');
  });

  it('strips a trailing semicolon before wrapping', () => {
    expect(buildVerifySql('SELECT a FROM t;', [], 'sqlite')).toBe(
      'SELECT COUNT(*) AS "__cnt" FROM (SELECT a FROM t) AS "__reg_sub"',
    );
  });
});

describe('detectNumericColumns', () => {
  const CASES: ReadonlyArray<
    [columns: string[], rows: unknown[][], expected: string[]]
  > = [
    // number + numeric-string columns qualify; text columns are dropped
    [
      ['region', 'amount', 'qty', 'note'],
      [
        ['north', 10, '3', 'abc'],
        ['south', 20.5, '7', '123x'],
      ],
      ['amount', 'qty'],
    ],
    // all-null columns are skipped (no basis to SUM)
    [
      ['a', 'b'],
      [
        [1, null],
        [2, null],
      ],
      ['a'],
    ],
    // mixed number/text columns are rejected
    [['a'], [[1], ['x']], []],
    // only the first of duplicated result column names is kept
    [
      ['id', 'id'],
      [
        [1, 2],
        [3, 4],
      ],
      ['id'],
    ],
  ];

  it.each(CASES)('detectNumericColumns(%j) → %j', (columns, rows, expected) => {
    expect(detectNumericColumns(columns, rows)).toEqual(expected);
  });
});

describe('parseVerifyResult', () => {
  const CASES: ReadonlyArray<
    [
      numericCols: string[],
      result: Parameters<typeof parseVerifyResult>[1],
      expected: ReturnType<typeof parseVerifyResult>,
    ]
  > = [
    // the positional verify row maps back to column names
    [
      ['amount', 'qty'],
      { columns: ['__cnt', '__s0', '__s1'], rows: [[1234, 9876.5, '42']] },
      { rowCount: 1234, sums: { amount: 9876.5, qty: 42 } },
    ],
    // an empty result row is tolerated
    [['a'], { columns: ['__cnt'], rows: [] }, { rowCount: 0, sums: {} }],
  ];

  it.each(CASES)(
    'parseVerifyResult(%j) → %j',
    (numericCols, result, expected) => {
      expect(parseVerifyResult(numericCols, result)).toEqual(expected);
    },
  );
});

describe('sqlTextHash', () => {
  it('is whitespace-insensitive but case-sensitive', () => {
    expect(sqlTextHash('SELECT  1')).toBe(sqlTextHash(' SELECT 1 '));
    expect(sqlTextHash('select 1')).not.toBe(sqlTextHash('SELECT 1'));
  });
});
