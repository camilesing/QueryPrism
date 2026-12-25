import {
  appendLimit,
  hasTopLevelLimit,
  stripOuterLimit,
  stripTrailingSemicolon,
} from './limit-clause';

// Case tables: one row per input → expected output. The comment above a row
// carries the intent the old per-case `it` names used to state.

describe('limit-clause', () => {
  describe('hasTopLevelLimit', () => {
    const CASES: ReadonlyArray<[sql: string, expected: boolean]> = [
      ['SELECT a FROM t LIMIT 10', true],
      ['SELECT a FROM t LIMIT 10 OFFSET 5', true],
      ['SELECT a FROM t LIMIT 5, 10', true],
      // The old whole-SQL regex saw the inner LIMIT and skipped the append,
      // so the outer aggregation returned unbounded rows.
      ['SELECT a FROM (SELECT a FROM t LIMIT 5) x', false],
      ['WITH c AS (SELECT a FROM t LIMIT 3) SELECT a FROM c', false],
      // ...but the LIMIT of the outer query over a CTE counts.
      ['WITH c AS (SELECT a FROM t) SELECT a FROM c LIMIT 7', true],
      // PRAGMA is read-only-allowed but not SELECT-shaped for the parser —
      // the regex fallback decides.
      ['PRAGMA table_info LIMIT 2', true],
      ['PRAGMA table_info(user)', false],
    ];

    it.each(CASES)('hasTopLevelLimit(%j) → %s', (sql, expected) => {
      expect(hasTopLevelLimit(sql)).toBe(expected);
    });
  });

  describe('stripTrailingSemicolon', () => {
    const CASES: ReadonlyArray<[sql: string, expected: string]> = [
      // trailing semicolons with surrounding whitespace
      ['SELECT 1 ;\n', 'SELECT 1'],
      ['SELECT 1;; ', 'SELECT 1'],
      // nothing to strip: the statement is left alone
      ['SELECT 1', 'SELECT 1'],
    ];

    it.each(CASES)('stripTrailingSemicolon(%j) → %j', (sql, expected) => {
      expect(stripTrailingSemicolon(sql)).toBe(expected);
    });
  });

  describe('appendLimit', () => {
    const CASES: ReadonlyArray<[sql: string, limit: number, expected: string]> =
      [
        ['SELECT a FROM t', 500, 'SELECT a FROM t LIMIT 500'],
        // the trailing semicolon is stripped before appending
        ['SELECT a FROM t;', 500, 'SELECT a FROM t LIMIT 500'],
        ['SELECT a FROM t ;\n', 500, 'SELECT a FROM t LIMIT 500'],
        // the outer query already limits: the SQL stays untouched
        ['SELECT a FROM t LIMIT 10', 500, 'SELECT a FROM t LIMIT 10'],
        // metadata statements take no LIMIT (SHOW … LIMIT is a syntax error)
        ['SHOW search_path', 1000, 'SHOW search_path'],
        ['EXPLAIN SELECT a FROM t', 1000, 'EXPLAIN SELECT a FROM t'],
        // the pipeline appends LIMIT 1000; a quota of 50 clamps it
        ['SELECT a FROM t LIMIT 1000', 50, 'SELECT a FROM t LIMIT 50'],
        [
          'SELECT a FROM t LIMIT 1000 OFFSET 5',
          50,
          'SELECT a FROM t LIMIT 50 OFFSET 5',
        ],
        // a stricter LIMIT is kept as is
        ['SELECT a FROM t LIMIT 10', 50, 'SELECT a FROM t LIMIT 10'],
        // an inner LIMIT is never clamped (only appended outside)
        [
          'SELECT a FROM (SELECT a FROM t LIMIT 1000) x',
          50,
          'SELECT a FROM (SELECT a FROM t LIMIT 1000) x LIMIT 50',
        ],
        // an inner LIMIT does not suppress the outer append
        [
          'SELECT a FROM (SELECT a FROM t LIMIT 5) x',
          500,
          'SELECT a FROM (SELECT a FROM t LIMIT 5) x LIMIT 500',
        ],
      ];

    it.each(CASES)('appendLimit(%j, %d) → %j', (sql, limit, expected) => {
      expect(appendLimit(sql, limit)).toBe(expected);
    });
  });
});

// ─────────────── residual branch arms (coverage tail) ──────────────────────

describe('limit-clause — residual arms (coverage tail)', () => {
  it('parses under the datasource dialect: PG-only syntax keeps the subquery hole closed', () => {
    // The default (MySQL) grammar fails on NULLS LAST / FILTER; that fallback
    // used to match the inner LIMIT and leave the outer query unbounded.
    const sql =
      'SELECT * FROM (SELECT * FROM t ORDER BY ts DESC NULLS LAST LIMIT 50000) q';
    expect(hasTopLevelLimit(sql, 'pg')).toBe(false);
    expect(appendLimit(sql, 100, 'pg')).toMatch(/\) q LIMIT 100$/);
    expect(
      appendLimit(
        'SELECT count(*) FILTER (WHERE ok) FROM t LIMIT 7',
        100,
        'pg',
      ),
    ).toMatch(/LIMIT 7$/);
  });

  it('an unmapped engine still answers from the default grammar', () => {
    expect(
      hasTopLevelLimit(
        'SELECT * FROM (SELECT * FROM t LIMIT 50000) q',
        'oracle',
      ),
    ).toBe(false);
    expect(hasTopLevelLimit('SELECT a FROM t LIMIT 3', 'oracle')).toBe(true);
  });

  it('hasTopLevelLimit inspects only the FIRST statement of a multi-statement AST', () => {
    // array AST: the LIMIT on the second statement is not the outer limit
    expect(hasTopLevelLimit('SELECT a FROM t; SELECT b FROM u LIMIT 3')).toBe(
      false,
    );
    // ...but a LIMIT on the first statement is
    expect(hasTopLevelLimit('SELECT a FROM t LIMIT 4; SELECT b FROM u')).toBe(
      true,
    );
  });

  it('stripOuterLimit defaults the engine to the parser default dialect', () => {
    // no engine argument → default-arg '' → unknown dialect → opt undefined
    const out = stripOuterLimit('SELECT a FROM t LIMIT 10');
    expect(out).not.toMatch(/limit/i);
    // an unmapped engine name takes the same default-dialect path
    expect(stripOuterLimit('SELECT a FROM t LIMIT 10', 'oracle')).toBe(out);
    // sqlite maps to its own dialect
    expect(stripOuterLimit('SELECT a FROM t LIMIT 10', 'sqlite')).not.toMatch(
      /limit/i,
    );
  });

  it('stripOuterLimit leaves a limit-free multi-statement input untouched', () => {
    const sql = 'SELECT a FROM t; SELECT b FROM u';
    expect(stripOuterLimit(sql, 'postgres')).toBe(sql);
  });

  it('stripOuterLimit strips the first statement limit of a multi-statement AST', () => {
    // array AST with a limit on the first statement → the clone is re-serialized
    // as a single-element array (known sqlify quirk: later statements drop)
    const out = stripOuterLimit(
      'SELECT a FROM t LIMIT 5; SELECT b FROM u',
      'mysql',
    );
    expect(out).not.toMatch(/limit/i);
    expect(out).toMatch(/FROM/i);
  });
});
