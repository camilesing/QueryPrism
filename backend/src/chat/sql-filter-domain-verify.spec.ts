import type { EngineType } from '../llm/ai-question';
import {
  closestValues,
  repeatViolations,
  renderDomainFeedback,
  verifyFilterValues,
  type DomainViolation,
  type EnumDomain,
} from './sql-filter-domain-verify';

const DOMAINS: EnumDomain[] = [
  {
    tableName: 'customers',
    fieldName: 'region',
    values: ['north', 'south', 'east'],
  },
  { tableName: 'orders', fieldName: 'status', values: ['paid', 'shipped'] },
  { tableName: 'customers', fieldName: 'tier', values: ['1', '2', '3'] },
];
const ENGINES: EngineType[] = ['MySQL', 'PostgreSQL', 'SQLite'];
const FROM = 'FROM orders o JOIN customers c ON o.cid = c.id';
const run = (where: string, engine: EngineType, domains = DOMAINS) =>
  verifyFilterValues(`SELECT o.id ${FROM} WHERE ${where}`, engine, domains);

describe('nested SELECTs (GATE-DOMAIN: a rejected literal moved into a CTE)', () => {
  const NESTED = [
    // CTE body
    `WITH t AS (SELECT id, status FROM orders WHERE status = 'bad') SELECT x.id FROM t x`,
    // derived table
    `SELECT s.id FROM (SELECT id, status FROM orders WHERE status = 'bad') s`,
    // subquery in WHERE
    `SELECT id FROM customers WHERE id IN (SELECT cid FROM orders WHERE status = 'bad')`,
  ];
  for (const engine of ENGINES) {
    it.each(NESTED)('%s flags the nested literal: %s', (sql) => {
      const r = verifyFilterValues(sql, engine, DOMAINS);
      expect(r.violations.map((v) => v.literal)).toEqual(['bad']);
    });
    it(`${engine}: keeps the outer verdict first and resolves each scope on its own`, () => {
      const r = verifyFilterValues(
        `WITH t AS (SELECT id, status FROM orders WHERE status = 'bad') ` +
          `SELECT x.id FROM t x JOIN customers c ON c.id = x.id WHERE c.region = 'west' AND x.status = 'odd'`,
        engine,
        DOMAINS,
      );
      // x.status reads the CTE alias → no domain; the CTE body's orders.status
      // and the outer customers.region are both checked
      expect(r.violations.map((v) => v.column)).toEqual(['region', 'status']);
      expect(r.checked).toBe(2);
    });
  }
});

describe('repeatViolations (GATE-DOMAIN: the retry still compares the same pair)', () => {
  const prev: DomainViolation[] = [
    {
      table: 'orders',
      column: 'status',
      literal: '正常',
      candidates: ['active'],
    },
  ];
  it('finds the pair again under OR, NOT or a CTE alias', () => {
    for (const sql of [
      `SELECT 1 FROM orders WHERE status = '正常' OR status = 'active'`,
      `SELECT 1 FROM orders WHERE NOT (status <> '正常')`,
      `WITH t AS (SELECT status FROM orders) SELECT 1 FROM t WHERE status = '正常'`,
      `SELECT 1 FROM orders WHERE status IN ('active', '正常')`,
      `SELECT 1 FROM orders WHERE STATUS LIKE '正常'`,
    ]) {
      expect(repeatViolations(sql, prev)).toEqual(prev);
    }
  });
  it('is quiet once the filter is dropped or uses a domain value', () => {
    for (const sql of [
      `SELECT 1 FROM orders WHERE status = 'active'`,
      `SELECT 1 FROM orders`,
      // the word elsewhere (a CASE label) is not the rejected comparison
      `SELECT CASE WHEN status = 'active' THEN '正常' END FROM orders`,
      // another column with the same literal
      `SELECT 1 FROM orders WHERE remark = '正常'`,
    ]) {
      expect(repeatViolations(sql, prev)).toEqual([]);
    }
  });
  it('escapes regex metacharacters in the column and the literal', () => {
    const odd: DomainViolation[] = [
      { table: 't', column: 'a.b', literal: "x') OR (1=1 --", candidates: [] },
    ];
    expect(() => repeatViolations('SELECT 1', odd)).not.toThrow();
    expect(
      repeatViolations(`SELECT 1 FROM t WHERE a.b = 'x'') OR (1=1 --'`, odd),
    ).toEqual(odd);
  });
});

describe.each(ENGINES)('sql-filter-domain-verify · %s', (engine) => {
  it('flags an equality literal outside the domain and resolves the alias', () => {
    const r = run("c.region = 'nort'", engine);
    expect(r.ok).toBe(false);
    expect(r.checked).toBe(1);
    expect(r.violations).toEqual([
      {
        table: 'customers',
        column: 'region',
        literal: 'nort',
        // the whole (3-value) domain is close enough to list, nearest first
        candidates: ['north', 'south', 'east'],
      },
    ]);
  });

  it('flags only the offending members of an IN list', () => {
    const r = run("o.status IN ('paid', 'cancelled', ' shipped ')", engine);
    expect(r.violations.map((v) => v.literal)).toEqual(['cancelled']);
    expect(r.violations[0].candidates).toEqual(['paid', 'shipped']);
    // whitespace is trimmed — but a case-only difference IS a violation
    // (exact match; see the module's known limitations)
    expect(run("o.status IN ('paid', ' shipped ')", engine).ok).toBe(true);
    expect(
      run("o.status = 'SHIPPED'", engine).violations[0].candidates,
    ).toEqual(['shipped', 'paid']);
  });

  it('passes when every hard-filter literal is in its domain', () => {
    const r = run(
      "c.region = 'north' AND o.status IN ('paid', 'shipped')",
      engine,
    );
    expect(r).toEqual({ ok: true, violations: [], checked: 3 });
  });

  it('resolves an unqualified column by its name across tables', () => {
    const ok = verifyFilterValues(
      `SELECT id FROM customers WHERE region = 'north'`,
      engine,
      DOMAINS,
    );
    expect(ok).toEqual({ ok: true, violations: [], checked: 1 });
    const bad = verifyFilterValues(
      `SELECT id FROM customers WHERE region = 'west'`,
      engine,
      DOMAINS,
    );
    expect(bad.violations[0]).toMatchObject({
      table: 'customers',
      literal: 'west',
    });
  });

  it("does not use another table's domain for a qualified column", () => {
    // `o.region` is the orders table: it has no region domain → untouched
    expect(run("o.region = 'whatever'", engine)).toEqual({
      ok: true,
      violations: [],
      checked: 0,
    });
  });

  it('compares numeric literals numerically against string domains', () => {
    expect(run('c.tier = 3', engine).ok).toBe(true);
    const r = run('c.tier = 4', engine);
    expect(r.violations[0]).toMatchObject({
      literal: '4',
      candidates: ['1', '2', '3'],
    });
  });

  it('leaves soft predicates alone (OR, NOT IN, !=, LIKE, functions, ranges)', () => {
    for (const where of [
      "c.region = 'west' OR c.region = 'north'",
      "NOT (c.region = 'west')",
      "c.region NOT IN ('west')",
      "c.region != 'west'",
      "c.region <> 'west'",
      "c.region LIKE '%west%'",
      "UPPER(c.region) = 'WEST'",
      'o.amount >= 100',
      'c.region = c.tier',
    ]) {
      expect(run(where, engine)).toEqual({
        ok: true,
        violations: [],
        checked: 0,
      });
    }
  });

  it('does not inspect JOIN ... ON or a column read through a CTE / derived alias (fail open)', () => {
    // a subquery's WHERE is inspected on its own FROM (GATE-DOMAIN)
    const sub = verifyFilterValues(
      `SELECT id FROM customers WHERE id IN (SELECT cid FROM orders WHERE status = 'nope')`,
      engine,
      DOMAINS,
    );
    expect(sub.checked).toBe(1);
    expect(sub.violations.map((v) => v.literal)).toEqual(['nope']);
    const joinOn = verifyFilterValues(
      `SELECT c.id FROM customers c JOIN orders o ON o.status = 'nope'`,
      engine,
      DOMAINS,
    );
    expect(joinOn.checked).toBe(0);
    // the main SELECT reads the CTE `t`, not a physical table: the same
    // column name never borrows customers.region's domain
    const cte = verifyFilterValues(
      `WITH t AS (SELECT * FROM customers) SELECT * FROM t WHERE region = 'west'`,
      engine,
      DOMAINS,
    );
    expect(cte).toEqual({ ok: true, violations: [], checked: 0 });
    const derived = verifyFilterValues(
      `SELECT * FROM (SELECT region FROM customers) x WHERE region = 'west'`,
      engine,
      DOMAINS,
    );
    expect(derived.checked).toBe(0);
  });

  it('fails open on an unparsable statement or when there is no domain', () => {
    expect(
      verifyFilterValues('SELECT FROM WHERE', engine, DOMAINS),
    ).toMatchObject({
      ok: true,
      skipped: 'unparsable',
    });
    expect(run("c.region = 'west'", engine, [])).toEqual({
      ok: true,
      violations: [],
      checked: 0,
    });
  });
});

describe('sql-filter-domain-verify · helpers', () => {
  it('ranks the closest values: exact-insensitive, containment, then edit distance', () => {
    const values = ['northeast', 'north', 'south', 'North West', 'n'];
    expect(closestValues('NORTH', values, 3)).toEqual([
      'north',
      'northeast',
      'North West',
    ]);
    expect(closestValues('south', values, 2)).toEqual(['south', 'north']);
  });

  it('renders one feedback line per violation with the candidates', () => {
    const fb = renderDomainFeedback([
      {
        table: 'customers',
        column: 'region',
        literal: 'nort',
        candidates: ['north'],
      },
    ]);
    expect(fb).toBe(
      "Filter value 'nort' for customers.region is not one of its possible values. " +
        "Closest values: 'north'. Use one of the existing values or drop the filter.",
    );
    expect(renderDomainFeedback([])).toBe('');
  });
});
