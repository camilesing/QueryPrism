import { parseSqlIntent } from '../llm/sql-intent';
import {
  dateLiterals,
  intentCheckFlags,
  intentCheckMessages,
  questionTopN,
  verifySqlIntent,
  type IntentCheckFlags,
  type IntentCheckMessages,
} from './sql-intent-verify';

const ON: IntentCheckFlags = {
  topN: true,
  timeRange: true,
  timeGrain: true,
  comparison: true,
  groupBy: true,
};

const messages: IntentCheckMessages = {
  topN: (want, got) => `top_n:${want}:${got ?? 'none'}`,
  timeRange: (literal) => `time_range:${literal}`,
  timeGrain: (grain) => `time_grain:${grain}`,
  comparison: () => 'comparison',
  groupBy: (missing) => `group_by:${missing.join(',')}`,
};

const dialects = ['mysql', 'postgresql', 'sqlite'] as const;

function run(
  sql: string,
  intent: Record<string, unknown> | null,
  question = '',
  flags: Partial<IntentCheckFlags> = {},
  dialect: (typeof dialects)[number] = 'postgresql',
) {
  return verifySqlIntent({
    sql,
    intent,
    question,
    dialect,
    flags: { ...ON, ...flags },
    messages,
  }).map((v) => v.message);
}

describe('parseSqlIntent', () => {
  it('drops only the unusable member and keeps the rest', () => {
    // group_by holds a non-string → that member is ignored, the rest stays.
    expect(
      parseSqlIntent({
        top_n: 10.7,
        time_range: { start: '2024-01-01', end: '2024-03-31' },
        time_grain: ' Month ',
        comparison: true,
        group_by: ['region', 3],
      }),
    ).toEqual({
      top_n: 10,
      time_range: { start: '2024-01-01', end: '2024-03-31' },
      time_grain: 'month',
      comparison: true,
    });
  });

  it('keeps a well-formed intent and ignores junk members', () => {
    expect(
      parseSqlIntent({
        top_n: 10,
        time_range: { start: '2024-01-01', end: '2024-03-31' },
        time_grain: 'Month',
        comparison: true,
        group_by: ['region', 'channel'],
        topN: 'alias-ignored',
      }),
    ).toEqual({
      top_n: 10,
      time_range: { start: '2024-01-01', end: '2024-03-31' },
      time_grain: 'month',
      comparison: true,
      group_by: ['region', 'channel'],
    });
    expect(parseSqlIntent(null)).toBeNull();
    expect(parseSqlIntent('top 10')).toBeNull();
    expect(parseSqlIntent({})).toBeNull();
    expect(parseSqlIntent({ top_n: -1, time_grain: '' })).toBeNull();
  });
});

describe('questionTopN', () => {
  it('reads 「前 N」「top N」「N 行」 and takes the smallest', () => {
    expect(questionTopN('销售额前10名的客户')).toBe(10);
    expect(questionTopN('TOP 5 products')).toBe(5);
    expect(questionTopN('显示 20 行')).toBe(20);
    expect(questionTopN('前 30 行，只要 top 5')).toBe(5);
  });

  it('ignores time spans and plain numbers', () => {
    expect(questionTopN('前3个月的销售额')).toBeNull();
    expect(questionTopN('最近 7 天的订单')).toBeNull();
    expect(questionTopN('2024 年的总额')).toBeNull();
  });
});

describe.each(dialects)('verifySqlIntent (%s)', (dialect) => {
  // The same semantic query in every dialect.
  const monthly = {
    mysql:
      "SELECT DATE_FORMAT(o.created_at, '%Y-%m') AS m, SUM(o.amount) AS s FROM orders o WHERE o.created_at >= '2024-01-01' AND o.created_at < '2024-04-01' GROUP BY DATE_FORMAT(o.created_at, '%Y-%m') LIMIT 1000",
    postgresql:
      "SELECT DATE_TRUNC('month', o.created_at) AS m, SUM(o.amount) AS s FROM orders o WHERE o.created_at >= '2024-01-01' AND o.created_at < '2024-04-01' GROUP BY DATE_TRUNC('month', o.created_at) LIMIT 1000",
    sqlite:
      "SELECT STRFTIME('%Y-%m', o.created_at) AS m, SUM(o.amount) AS s FROM orders o WHERE o.created_at >= '2024-01-01' AND o.created_at < '2024-04-01' GROUP BY STRFTIME('%Y-%m', o.created_at) LIMIT 1000",
  }[dialect];
  const dayGrain = {
    mysql:
      'SELECT DATE(o.created_at) AS d, COUNT(*) AS c FROM orders o GROUP BY DATE(o.created_at)',
    postgresql:
      'SELECT DATE(o.created_at) AS d, COUNT(*) AS c FROM orders o GROUP BY DATE(o.created_at)',
    sqlite:
      'SELECT DATE(o.created_at) AS d, COUNT(*) AS c FROM orders o GROUP BY DATE(o.created_at)',
  }[dialect];
  const yearGrain = {
    mysql:
      'SELECT YEAR(o.created_at) AS y, COUNT(*) AS c FROM orders o GROUP BY YEAR(o.created_at)',
    postgresql:
      'SELECT EXTRACT(YEAR FROM o.created_at) AS y, COUNT(*) AS c FROM orders o GROUP BY EXTRACT(YEAR FROM o.created_at)',
    sqlite:
      "SELECT STRFTIME('%Y', o.created_at) AS y, COUNT(*) AS c FROM orders o GROUP BY STRFTIME('%Y', o.created_at)",
  }[dialect];

  it('passes a SQL that honours its declaration and the question cap', () => {
    expect(
      run(monthly, {
        top_n: 1000,
        time_range: { start: '2024-01-01', end: '2024-03-31' },
        time_grain: 'month',
        group_by: ['m'],
      }),
    ).toEqual([]);
    expect(run(`${monthly} `, null, 'monthly revenue')).toEqual([]);
  });

  it('flags an outer LIMIT above the declared or the question-named cap', () => {
    expect(run(monthly, { top_n: 10 })).toEqual(['top_n:10:1000']);
    expect(run(monthly, null, '每月销售额，只要前 12 行')).toEqual([
      'top_n:12:1000',
    ]);
    const noLimit = monthly.replace(' LIMIT 1000', '');
    expect(run(noLimit, { top_n: 5 })).toEqual(['top_n:5:none']);
    expect(run(noLimit, null, 'top 5')).toEqual(['top_n:5:none']);
  });

  it('flags a time grain that the outer GROUP BY does not encode', () => {
    expect(run(dayGrain, { time_grain: 'month' })).toEqual([
      'time_grain:month',
    ]);
    expect(run(yearGrain, { time_grain: 'day' })).toEqual(['time_grain:day']);
    expect(run(dayGrain, { time_grain: 'day' })).toEqual([]);
    expect(run(yearGrain, { time_grain: 'year' })).toEqual([]);
    // A time-named column without a recognizable grain is accepted.
    expect(
      run('SELECT created_at, COUNT(*) FROM orders GROUP BY created_at', {
        time_grain: 'day',
      }),
    ).toEqual([]);
  });

  it('flags a date literal outside the declared time range', () => {
    expect(
      run(monthly, { time_range: { start: '2024-02-01', end: '2024-03-31' } }),
    ).toEqual(['time_range:2024-01-01']);
    expect(
      run(monthly, { time_range: { start: '2024-01-01', end: '2024-03-31' } }),
    ).toEqual([]);
    // A start-only range declares no upper bound → nothing to contradict.
    expect(run(monthly, { time_range: { start: '2024-01-01' } })).toEqual([]);
    // An end-only range still catches a literal beyond its exclusive bound.
    expect(run(monthly, { time_range: { end: '2024-02-28' } })).toEqual([
      'time_range:2024-04-01',
    ]);
    // An exclusive lower bound one day before `start` is still inside.
    const exclusiveLower = monthly.replace(">= '2024-01-01'", "> '2023-12-31'");
    expect(
      run(exclusiveLower, {
        time_range: { start: '2024-01-01', end: '2024-03-31' },
      }),
    ).toEqual([]);
    // Two days before is a real stray.
    expect(
      run(monthly.replace(">= '2024-01-01'", ">= '2023-12-30'"), {
        time_range: { start: '2024-01-01', end: '2024-03-31' },
      }),
    ).toEqual(['time_range:2023-12-30']);
  });

  it('flags a missing second window for a declared comparison, but only when switched on', () => {
    expect(run(monthly, { comparison: true })).toEqual(['comparison']);
    const compared = monthly.replace(
      'LIMIT 1000',
      "UNION ALL SELECT DATE_FORMAT(o.created_at, '%Y-%m'), SUM(o.amount) FROM orders o WHERE o.created_at >= '2023-01-01' AND o.created_at < '2023-04-01' GROUP BY DATE_FORMAT(o.created_at, '%Y-%m') LIMIT 1000",
    );
    // postgres / sqlite variants of the same UNION for their own dialects
    const unionSql =
      dialect === 'mysql'
        ? compared
        : dialect === 'postgresql'
          ? `${monthly} UNION ALL ${monthly.replace(/2024-/g, '2023-')}`
          : `${monthly} UNION ALL ${monthly.replace(/2024-/g, '2023-')}`;
    expect(run(unionSql, { comparison: true })).toEqual([]);
    expect(
      run(monthly, { comparison: true }, '', { comparison: false }),
    ).toEqual([]);
  });

  it('flags a declared grouping column missing from the outer GROUP BY', () => {
    expect(run(monthly, { group_by: ['customer'] })).toEqual([
      'group_by:customer',
    ]);
    expect(run(monthly, { group_by: ['m'] })).toEqual([]);
    expect(
      run(monthly, { group_by: ['customer'] }, '', { groupBy: false }),
    ).toEqual([]);
  });

  it('skips everything for an intent that is absent or a SQL it cannot parse', () => {
    expect(run('SELECT 1', null, 'no cap here')).toEqual([]);
    expect(run('this is not sql', { top_n: 5 })).toEqual([]);
    expect(run('SELECT * FROM orders', { top_n: 5 })).toEqual(['top_n:5:none']);
  });
});

describe('intentCheckFlags / intentCheckMessages adapters', () => {
  it('map the runtime config and the chat message set', () => {
    const flags = intentCheckFlags({
      intentCheckTopN: true,
      intentCheckTimeRange: false,
      intentCheckTimeGrain: true,
      intentCheckComparison: false,
      intentCheckGroupBy: true,
    });
    expect(flags).toEqual({
      topN: true,
      timeRange: false,
      timeGrain: true,
      comparison: false,
      groupBy: true,
    });
    const m = intentCheckMessages({
      intentTopN: (want, got) => `${want}/${got}`,
      intentTimeRange: (l) => l,
      intentTimeGrain: (g) => g,
      intentComparison: () => 'cmp',
      intentGroupBy: (xs) => xs.join('+'),
    });
    expect(m.topN(3, null)).toBe('3/null');
    expect(m.groupBy(['a', 'b'])).toBe('a+b');
  });

  it('dateLiterals normalizes every supported literal shape', () => {
    expect(
      dateLiterals(
        "a = '2024-1-5' AND b = '2024/02/06 10:00' AND c = '20240307' AND d = 'x'",
      ),
    ).toEqual(['2024-01-05', '2024-02-06', '2024-03-07']);
  });
});

describe('verifySqlIntent dialect aliases', () => {
  it('accepts the raw datasource types (pg, excel) the chat pipeline passes', () => {
    // The parser rejected 'pg' as an unknown database and the error was
    // swallowed as "unparseable" — every check was silently off for PG.
    const check = (dialect: string) =>
      verifySqlIntent({
        sql: 'SELECT * FROM t LIMIT 500',
        intent: { top_n: 10 },
        question: '',
        dialect,
        flags: { ...ON },
        messages,
      }).map((v) => v.message);
    expect(check('pg')).toEqual(['top_n:10:500']);
    expect(check('excel')).toEqual(['top_n:10:500']);
    expect(check('postgresql')).toEqual(['top_n:10:500']);
  });
});
