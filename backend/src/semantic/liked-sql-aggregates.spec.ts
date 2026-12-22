// Spec for the aggregate extractor (semantic-layer plan M8): the three
// dialects, alias resolution, attribution rules and everything that is skipped.
import { extractSqlAggregates } from './liked-sql-aggregates';

const ENGINES = ['MySQL', 'PostgreSQL', 'SQLite'] as const;

describe('extractSqlAggregates', () => {
  it.each(ENGINES)(
    'reads FROM/JOIN aggregates with aliases resolved under %s',
    (engine) => {
      const scan = extractSqlAggregates(
        'SELECT o.region, COUNT(DISTINCT o.customer_id) AS buyers, SUM(o.amount) total ' +
          'FROM orders o JOIN customers c ON o.customer_id = c.id GROUP BY o.region',
        engine,
      );
      expect(scan.skipped).toBeUndefined();
      expect(scan.aggregates).toEqual([
        {
          aggregation: 'COUNT_DISTINCT',
          table: 'orders',
          column: 'customer_id',
        },
        { aggregation: 'SUM', table: 'orders', column: 'amount' },
      ]);
      expect(scan.unattributed).toBe(0);
    },
  );

  it('an unqualified column belongs to the only table; over several tables it is unattributed', () => {
    expect(
      extractSqlAggregates(
        'SELECT SUM(amount), MAX(price) FROM sales',
        'SQLite',
      ).aggregates,
    ).toEqual([
      { aggregation: 'SUM', table: 'sales', column: 'amount' },
      { aggregation: 'MAX', table: 'sales', column: 'price' },
    ]);
    const scan = extractSqlAggregates(
      'SELECT SUM(amount) FROM sales JOIN orders ON sales.id = orders.id',
      'MySQL',
    );
    expect(scan.aggregates).toEqual([]);
    expect(scan.unattributed).toBe(1);
  });

  it('quoted PostgreSQL identifiers resolve', () => {
    const scan = extractSqlAggregates(
      'SELECT AVG("s"."amount") FROM "sales" "s"',
      'PostgreSQL',
    );
    expect(scan.aggregates).toEqual([
      { aggregation: 'AVG', table: 'sales', column: 'amount' },
    ]);
  });

  it('COUNT(*), window aggregates and aggregate expressions never count', () => {
    const scan = extractSqlAggregates(
      'SELECT COUNT(*), SUM(amount) OVER (PARTITION BY region), ' +
        'SUM(amount * 2), MIN(amount) FROM sales',
      'MySQL',
    );
    expect(scan.skipped).toBeUndefined();
    expect(scan.aggregates).toEqual([
      { aggregation: 'MIN', table: 'sales', column: 'amount' },
    ]);
    expect(scan.unattributed).toBe(0);
    // SUM(DISTINCT x) is not even parseable by node-sql-parser (only COUNT
    // DISTINCT is) — reported as unparsable rather than misread
    expect(
      extractSqlAggregates('SELECT SUM(DISTINCT amount) FROM sales', 'MySQL')
        .skipped,
    ).toBe('unparsable');
  });

  it('finds an aggregate nested in a plain function and de-duplicates repeats', () => {
    const scan = extractSqlAggregates(
      'SELECT ROUND(SUM(amount), 2), SUM(amount) FROM sales',
      'MySQL',
    );
    expect(scan.aggregates).toEqual([
      { aggregation: 'SUM', table: 'sales', column: 'amount' },
    ]);
  });

  it('aggregates inside a subquery or CTE body are not read', () => {
    const scan = extractSqlAggregates(
      'WITH t AS (SELECT SUM(amount) s FROM sales) SELECT region FROM sales JOIN orders ON sales.id = orders.id',
      'SQLite',
    );
    expect(scan.aggregates).toEqual([]);
  });

  it('an unparsable statement or a non-SELECT is reported, never thrown', () => {
    expect(extractSqlAggregates('SELECT FROM WHERE', 'MySQL')).toEqual({
      aggregates: [],
      unattributed: 0,
      skipped: 'unparsable',
    });
    expect(
      extractSqlAggregates('UPDATE sales SET amount = 1', 'MySQL').skipped,
    ).toBe('unparsable');
  });
});
