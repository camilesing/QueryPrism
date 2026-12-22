import {
  EMPTY_COUNT_MAX_COLUMNS,
  allNullFields,
  buildEmptyCountSql,
  chunkOf,
  emptySuggestion,
  metricCode,
  profileColumns,
  suggestForField,
  type FieldProfile,
} from './semantic-proposal';

const opts = { enumMaxValues: 50 };

function profile(
  values: unknown[],
  fieldType?: string,
  pk = false,
): FieldProfile {
  const [p] = profileColumns(
    ['c'],
    values.map((v) => [v]),
    {
      fieldTypes: fieldType ? { c: fieldType } : {},
      primaryKeys: pk ? ['c'] : [],
    },
  );
  return p;
}

function kinds(p: FieldProfile) {
  return suggestForField(p, opts).map((s) => `${s.kind}:${s.role ?? ''}`);
}

describe('profileColumns', () => {
  it('computes null / numeric / time / boolean ratios per column', () => {
    const [amount, flag, note] = profileColumns(
      ['amount', 'flag', 'note'],
      [
        [10, 'yes', 'a'],
        [2.5, 'no', null],
        [null, true, 'N/A'],
        ['30', 'false', 'b'],
      ],
    );
    expect(amount.nonNull).toBe(3);
    expect(amount.numericRatio).toBeCloseTo(1);
    expect(amount.allIntegers).toBe(false);
    expect(amount.minValue).toBe(2.5);
    expect(amount.maxValue).toBe(30);
    expect(flag.boolRatio).toBeCloseTo(1);
    expect(note.nonNull).toBe(2);
    expect(note.nullRatio).toBeCloseTo(0.5);
    expect(note.uniqueCount).toBe(2);
  });

  it('treats ISO, slash, compact and time-of-day strings as dates but not epoch integers', () => {
    expect(profile(['2024-01-05', '2024-01-06', '2024-01-07']).timeRatio).toBe(
      1,
    );
    expect(
      profile(['2024/01/05 10:00', '2024/01/06', '2024/01/07']).timeRatio,
    ).toBe(1);
    expect(profile(['20240105', '20240106', '20240107']).timeRatio).toBe(1);
    expect(profile(['08:30', '09:00:15', '23:59']).timeRatio).toBe(1);
    expect(profile([1704067200, 1704153600, 1704240000]).timeRatio).toBe(0);
    // An 8-digit number whose "month" is invalid is a number, not a date.
    expect(profile([20241305, 20249906, 20240007]).timeRatio).toBe(0);
  });
});

describe('suggestForField', () => {
  it('proposes time for a date column, with a type boost', () => {
    const plain = profile([
      '2024-01-01',
      '2024-01-02',
      '2024-01-03',
      '2024-01-04',
      '2024-01-05',
    ]);
    const typed = profile(
      ['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'],
      'timestamp',
    );
    expect(kinds(plain)).toEqual(['role:time']);
    expect(suggestForField(plain, opts)[0].confidence).toBe(0.9);
    expect(suggestForField(typed, opts)[0].confidence).toBe(0.95);
  });

  it('proposes dimension + enum for a boolean column', () => {
    const p = profile([true, false, true, 'yes', false]);
    expect(kinds(p)).toEqual(['role:dimension', 'enum:']);
  });

  it('proposes metric with SUM for additive-looking numbers and AVG otherwise', () => {
    const additive = profile([1, 2, 3, 2, 5, 1, 1, 2], 'INTEGER');
    const average = profile([0.2, 0.9, 1.7, 3.3, 7.1, 11.2], 'DOUBLE');
    const [role, metric] = suggestForField(additive, opts);
    expect(kinds(additive)).toEqual(['role:metric', 'metric:']);
    expect(role.role).toBe('metric');
    expect(metric.metric).toEqual({ name: 'c_sum', aggregation: 'SUM' });
    expect(suggestForField(average, opts)[1].metric).toEqual({
      name: 'c_avg',
      aggregation: 'AVG',
    });
  });

  it('keeps primary keys and identifier-like integers out of the metrics', () => {
    const pk = profile([1, 2, 3, 4, 5], 'INTEGER', true);
    expect(kinds(pk)).toEqual(['role:other']);
    const ids = profile(
      Array.from({ length: 30 }, (_, i) => 1000 + i),
      'BIGINT',
    );
    expect(kinds(ids)).toEqual(['role:other']);
  });

  it('proposes dimension + enum for low-cardinality text and nothing for free text', () => {
    const region = profile([
      'north',
      'south',
      'east',
      'north',
      'south',
      'west',
      'east',
      'north',
    ]);
    expect(kinds(region)).toEqual(['role:dimension', 'enum:']);
    // 90% unique: neither categorical nor identifier-like → no suggestion.
    const free = profile([
      'order accepted',
      'waiting for stock',
      'customer called twice',
      'shipped today',
      'pending review',
      'escalated',
      'escalated',
      'refund issued',
      'partially shipped',
      'on hold',
    ]);
    expect(kinds(free)).toEqual([]);
  });

  it('flags identifier-like text as other and skips sparse columns', () => {
    const code = profile(['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6']);
    expect(kinds(code)).toEqual(['role:other']);
    const sparse = profile([1, null, null, null, null]);
    expect(kinds(sparse)).toEqual([]);
  });

  it('derives a safe metric name from the column name', () => {
    const [p] = profileColumns(['订单 amount'], [[1], [2], [3], [2], [1], [2]]);
    const [, metric] = suggestForField(p, opts);
    expect(metric.metric?.name).toBe('amount_sum');
  });
});

describe('metricCode', () => {
  it('keeps ASCII slugs and disambiguates non-ASCII column names', () => {
    expect(metricCode('Pay Amount', 'SUM')).toBe('pay_amount_sum');
    // Every non-ASCII name used to collapse to value_<agg> — bulk-accepting
    // suggestions then overwrote earlier metrics.
    const a = metricCode('支付金额', 'sum');
    const b = metricCode('订单数量', 'sum');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^col_[0-9a-z]+_sum$/);
    // stable across calls
    expect(metricCode('支付金额', 'sum')).toBe(a);
  });
});

describe('all-null columns → empty (semantic-layer plan M3)', () => {
  const p = (
    field: string,
    sampledRows: number,
    nonNull: number,
  ): FieldProfile => ({
    field,
    fieldType: 'TEXT',
    isPrimaryKey: false,
    sampledRows,
    nonNull,
    uniqueCount: nonNull,
    uniqueRatio: nonNull ? 1 : 0,
    nullRatio: sampledRows ? 1 - nonNull / sampledRows : 1,
    numericRatio: 0,
    timeRatio: 0,
    boolRatio: 0,
    allIntegers: true,
    minValue: null,
    maxValue: null,
  });

  it('only columns NULL in a long enough sample are candidates, capped at 20', () => {
    const profiles = [
      p('a', 200, 0), // all-null → candidate
      p('b', 200, 1), // one value → not
      p('c', 2, 0), // sample shorter than MIN_NON_NULL → proves nothing
      ...Array.from({ length: 25 }, (_, i) => p(`n${i}`, 200, 0)),
    ];
    const out = allNullFields(profiles);
    expect(out).toHaveLength(EMPTY_COUNT_MAX_COLUMNS);
    expect(out.slice(0, 2)).toEqual(['a', 'n0']);
    expect(out).not.toContain('b');
    expect(out).not.toContain('c');
    expect(allNullFields([])).toEqual([]);
  });

  it('chunks consecutively and never yields an empty chunk', () => {
    expect(chunkOf([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkOf([], 50)).toEqual([]);
    expect(chunkOf([1], 50)).toEqual([[1]]);
  });

  it('builds one COUNT per column, quoted the connection way, positional', () => {
    expect(buildEmptyCountSql('sales', ['a', 'b'], 'ansi')).toBe(
      'SELECT COUNT("a") AS "c0", COUNT("b") AS "c1" FROM "sales"',
    );
    expect(buildEmptyCountSql('sales', ['a`b'], 'mysql')).toBe(
      'SELECT COUNT(`a``b`) AS `c0` FROM `sales`',
    );
    expect(buildEmptyCountSql('sales', [], 'ansi')).toBe('');
  });

  it('the empty suggestion carries confidence 1 and no params', () => {
    expect(emptySuggestion('legacy_code')).toEqual({
      kind: 'empty',
      field: 'legacy_code',
      confidence: 1,
      reason_key: 'all_null_table',
      reason_params: {},
    });
  });
});
