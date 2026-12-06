// sql-intent.spec — the optional `intent` object of a generate_sql result:
// the defensive parser and its pass-through in parseSqlResult (a malformed
// intent never disturbs the existing fields).
import { parseSqlResult } from './generator.service';
import { parseSqlIntent } from './sql-intent';

const base = {
  success: true,
  sql: 'SELECT id FROM users',
  tables: ['users'],
  chartType: 'table',
  brief: 'b',
};

describe('parseSqlIntent', () => {
  it('keeps every well-formed member', () => {
    expect(
      parseSqlIntent({
        top_n: 10,
        time_range: { start: '2024-01-01', end: '2024-03-31' },
        time_grain: ' Month ',
        comparison: true,
        group_by: ['region', 'channel'],
      }),
    ).toEqual({
      top_n: 10,
      time_range: { start: '2024-01-01', end: '2024-03-31' },
      time_grain: 'month',
      comparison: true,
      group_by: ['region', 'channel'],
    });
  });

  it('drops only the unusable member and keeps the rest', () => {
    expect(
      parseSqlIntent({ top_n: 10, comparison: 'yes', group_by: ['a', 3] }),
    ).toEqual({
      top_n: 10,
    });
    // No numbers, no negatives, no non-objects.
    expect(parseSqlIntent({ top_n: -1, time_grain: '' })).toBeNull();
    expect(parseSqlIntent(null)).toBeNull();
    expect(parseSqlIntent('top 10')).toBeNull();
    expect(parseSqlIntent([])).toBeNull();
  });
});

describe('parseSqlResult — optional intent', () => {
  it('maps a well-formed intent next to the existing fields', () => {
    const r = parseSqlResult(
      JSON.stringify({
        ...base,
        intent: { top_n: 10, time_grain: 'month', group_by: ['region'] },
      }),
    );
    expect(r).toMatchObject({
      success: true,
      sql: 'SELECT id FROM users',
      tables: ['users'],
      chartType: 'table',
      brief: 'b',
    });
    expect(r.intent).toEqual({
      top_n: 10,
      time_grain: 'month',
      group_by: ['region'],
    });
  });

  it('omits intent when it is absent or malformed', () => {
    expect(parseSqlResult(JSON.stringify(base)).intent).toBeUndefined();
    const malformed = parseSqlResult(
      JSON.stringify({ ...base, intent: 'top 10' }),
    );
    expect(malformed.intent).toBeUndefined();
    expect(malformed.success).toBe(true);
    expect(malformed.sql).toBe('SELECT id FROM users');
  });
});
