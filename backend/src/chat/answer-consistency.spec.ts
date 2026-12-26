import { readFileSync } from 'fs';
import { join } from 'path';
import {
  checkAnswerConsistency,
  collectComparables,
  detectRefusalWithData,
  extractNumbers,
  numericCell,
  pickHeadline,
  renderConsistencyFeedback,
  withinTolerance,
} from './answer-consistency';

const SALES = [
  ['华东', 1200],
  ['华南', 350],
];

describe('answer-consistency · number extraction', () => {
  it('folds Chinese units (万/亿/千/百 and compounds) and ASCII K/M/B', () => {
    const text =
      '营收 1.5万，其中 3千万 来自 A，2万亿 总盘，5百 单，约 20K 用户，1.5MB 文件，3亿 条';
    const values = extractNumbers(text).map((n) => n.value);
    expect(values).toEqual([15000, 3e7, 2e12, 500, 20000, 1.5, 3e8]);
    // `1.5MB`: MB is not a unit, the number stays 1.5
    expect(extractNumbers('1.5MB')[0].raw).toBe('1.5');
  });

  it('folds thousands separators and keeps decimals', () => {
    expect(extractNumbers('合计 2,345,678 元，环比 12.3%')[0].value).toBe(
      2345678,
    );
    expect(extractNumbers('合计 2,345,678 元，环比 12.3%')[1]).toMatchObject({
      value: 12.3,
      percent: true,
    });
  });

  it('keeps the fraction of a thousands-separated number (one token)', () => {
    // `1,234.5万` used to split into 1234 and 50000 — a false headline_mismatch.
    expect(extractNumbers('合计 1,234.5万 元')[0]).toMatchObject({
      value: 12345000,
      raw: '1,234.5万',
    });
    expect(extractNumbers('共 12,345.67 元')[0].value).toBe(12345.67);
  });

  it('excludes dates, years and clock times', () => {
    expect(
      extractNumbers(
        '2024年1月15日 的数据，2024-01-15 与 01/15/2024，12:30:45 更新',
      ).map((n) => n.value),
    ).toEqual([]);
    // a bare year is excluded, but a year immediately followed by a unit is a number
    expect(extractNumbers('在 2024 年增长到 8000').map((n) => n.value)).toEqual(
      [8000],
    );
    expect(extractNumbers('2024万').map((n) => n.value)).toEqual([2024e4]);
  });

  it('drops the sign and never qualifies zero as headline', () => {
    expect(extractNumbers('亏损 -3.5万')[0].value).toBe(35000);
    expect(pickHeadline(extractNumbers('共 0 条记录'))).toBeUndefined();
    expect(pickHeadline(extractNumbers(''))).toBeUndefined();
  });

  it('a null text extracts nothing', () => {
    expect(extractNumbers(null as never)).toEqual([]);
  });

  it('picks the largest magnitude as headline, first on ties', () => {
    const h = pickHeadline(
      extractNumbers('共 3 家门店，总额 9876 元，占比 12%'),
    );
    expect(h?.value).toBe(9876);
    expect(h?.raw).toBe('9876');
  });
});

describe('answer-consistency · comparable pool', () => {
  it('numericCell accepts numbers and numeric strings only', () => {
    expect(numericCell(12.5)).toBe(12.5);
    expect(numericCell('1,234.5')).toBe(1234.5);
    expect(numericCell('-7')).toBe(-7);
    expect(numericCell('12%')).toBeNull();
    expect(numericCell('0012')).toBe(12);
    expect(numericCell(true)).toBeNull();
    expect(numericCell(null)).toBeNull();
    expect(numericCell({ a: 1 })).toBeNull();
  });

  it('collects every numeric cell and per-column sums when not truncated', () => {
    const rows = [
      ['a', 10, 1.5],
      ['b', 20, 2.5],
    ];
    expect(collectComparables(rows, false)).toEqual({
      cells: [10, 1.5, 20, 2.5],
      sums: [30, 4],
      truncated: false,
    });
  });

  it('skips a column sum when any non-empty cell is non-numeric', () => {
    const rows = [
      ['a', 10, 1],
      ['b', 'n/a', 2],
    ];
    expect(collectComparables(rows, false).sums).toEqual([3]);
  });

  it('never builds column sums on a truncated result', () => {
    const pool = collectComparables(SALES, true);
    expect(pool.sums).toEqual([]);
    expect(pool.cells).toEqual([1200, 350]);
    expect(pool.truncated).toBe(true);
  });

  it('numericCell refuses non-finite numbers and digit runs beyond the range', () => {
    expect(numericCell(NaN)).toBeNull();
    expect(numericCell(Infinity)).toBeNull();
    // matches the numeric pattern but overflows Number
    expect(numericCell('9'.repeat(400))).toBeNull();
    expect(numericCell(12n)).toBe(12);
  });

  it('collectComparables tolerates missing/empty samples and ragged rows', () => {
    expect(collectComparables(null, false)).toEqual({
      cells: [],
      sums: [],
      truncated: false,
    });
    expect(collectComparables([], true)).toEqual({
      cells: [],
      sums: [],
      truncated: true,
    });
    // a non-array row and blank cells take no part in cells or sums
    expect(
      collectComparables(
        [[1, '2'], 'not a row', [undefined, '']] as never,
        false,
      ),
    ).toEqual({ cells: [1, 2], sums: [1, 2], truncated: false });
  });

  it('withinTolerance is relative to the larger magnitude, 0.1% by default', () => {
    expect(withinTolerance(1000, 1000.9)).toBe(true);
    expect(withinTolerance(1000, 1001.1)).toBe(false);
    expect(withinTolerance(0, 0)).toBe(true);
    expect(withinTolerance(0, 0.0001)).toBe(false);
    expect(withinTolerance(1200, 1201)).toBe(true);
    expect(withinTolerance(350, 350.3)).toBe(true);
  });
});

describe('answer-consistency · headline verdict', () => {
  const rows = [
    ['华东', 1200],
    ['华南', 350],
  ];

  it('passes when the headline equals a cell (0.1% tolerance, unit-converted)', () => {
    const r = checkAnswerConsistency(
      '华东地区销售额最高，达到 1200 元。',
      rows,
    );
    expect(r.flagged).toBe(false);
    expect(r.matched).toEqual({ by: 'cell', value: 1200 });
    expect(r.headline).toEqual({ raw: '1200', value: 1200, percent: false });
  });

  it('passes when the headline equals a column sum and the result is complete', () => {
    const r = checkAnswerConsistency('总销售额为 1550 元。', rows, {
      truncated: false,
    });
    expect(r.flagged).toBe(false);
    expect(r.matched).toEqual({ by: 'column_sum', value: 1550 });
    expect(r.pool.column_sums).toBe(1);
  });

  it('flags a fabricated headline that is neither a cell nor a sum', () => {
    const r = checkAnswerConsistency('总销售额高达 9999 元。', rows);
    expect(r.flagged).toBe(true);
    expect(r.reasons).toEqual(['headline_mismatch']);
    expect(r.matched).toBeNull();
  });

  it('does not compare against column sums when the result is truncated', () => {
    const r = checkAnswerConsistency('总销售额为 1550 元。', rows, {
      truncated: true,
    });
    expect(r.flagged).toBe(true);
    expect(r.reasons).toEqual(['headline_mismatch']);
    expect(r.pool).toEqual({ cells: 2, column_sums: 0, truncated: true });
  });

  it('converts units before comparing', () => {
    const big = [
      ['2024', 15000000],
      ['2023', 12000000],
    ];
    const r = checkAnswerConsistency('2024 年营收为 1.5千万。', big);
    expect(r.flagged).toBe(false);
    expect(r.headline?.value).toBe(1.5e7);
  });

  it('accepts a percentage headline against the value or value/100', () => {
    const ratio = [['A', 0.35]];
    expect(checkAnswerConsistency('A 的占比为 35%。', ratio).flagged).toBe(
      false,
    );
    const pct = [['A', 35]];
    expect(checkAnswerConsistency('A 的占比为 35%。', pct).flagged).toBe(false);
    expect(checkAnswerConsistency('A 的占比为 48%。', ratio).flagged).toBe(
      true,
    );
  });

  it('checks nothing when the text has no number or the result has no rows', () => {
    const noNumber = checkAnswerConsistency('整体表现平稳。', rows);
    expect(noNumber).toMatchObject({
      headline: null,
      flagged: false,
      reasons: [],
    });
    const noRows = checkAnswerConsistency('总额 1200 元。', []);
    expect(noRows).toMatchObject({
      flagged: true,
      reasons: ['headline_mismatch'],
    });
    const noResult = checkAnswerConsistency('总额 1200 元。', undefined);
    expect(noResult.flagged).toBe(true);
  });

  it('carries the kind and a stable, persistable shape', () => {
    const r = checkAnswerConsistency('总额 1200 元。', rows, {
      kind: 'predict',
    });
    expect(r.version).toBe(1);
    expect(r.kind).toBe('predict');
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  });
});

describe('answer-consistency · refusal with data', () => {
  const rows = [['a', 1]];

  it.each([
    '很抱歉，我无法提供相关数据。',
    '抱歉，没有查询到相关数据。',
    '对不起，无法回答这个问题。',
    '暂无相关数据。',
    '未找到匹配的记录。',
    'Sorry, I am unable to answer this question.',
    "Unfortunately, I can't provide the data you asked for.",
    'No data found for the given criteria.',
    'There are no records matching your question.',
  ])('flags the zh/en refusal %j', (text) => {
    expect(detectRefusalWithData(text, true)).toBe(true);
    const r = checkAnswerConsistency(text, rows);
    expect(r.flagged).toBe(true);
    expect(r.reasons).toEqual(['refused_with_data']);
  });

  it('does not flag a refusal when the result has no rows', () => {
    expect(detectRefusalWithData('很抱歉，没有查询到相关数据。', false)).toBe(
      false,
    );
    expect(
      checkAnswerConsistency('很抱歉，没有查询到相关数据。', []).flagged,
    ).toBe(false);
  });

  it('does not flag analysis that merely mentions missing data', () => {
    const analysis =
      '2024 年 1 月没有数据的门店有 12 家，其余门店合计销售额 1200 元，整体环比增长 8%。';
    const r = checkAnswerConsistency(analysis, [
      ['a', 12],
      ['b', 1200],
    ]);
    expect(r.refusal_with_data).toBe(false);
    expect(r.reasons).toEqual([]);
  });

  it('does not flag a plain analysis or a long text', () => {
    expect(
      detectRefusalWithData('华东地区销售额最高，达到 1200 元。', true),
    ).toBe(false);
    expect(
      detectRefusalWithData('很抱歉，无法提供数据。'.repeat(40), true),
    ).toBe(false);
  });
});

describe('answer-consistency · rewrite feedback', () => {
  it('is empty for a passing report', () => {
    expect(
      renderConsistencyFeedback(
        checkAnswerConsistency('总额 1 元。', [['a', 1]]),
      ),
    ).toBe('');
  });
  it('names the offending figure for a mismatch', () => {
    const r = checkAnswerConsistency('总额 9999 元。', [['a', 1]]);
    const fb = renderConsistencyFeedback(r);
    expect(fb).toContain('"9999"');
    expect(fb).toContain('NOT in the result');
    expect(fb).toContain('## Consistency Feedback (rewrite round)');
  });
  it('tells the model the result has rows for a refusal', () => {
    const r = checkAnswerConsistency('很抱歉，没有查询到相关数据。', [
      ['a', 1],
    ]);
    expect(renderConsistencyFeedback(r)).toContain('DOES contain rows');
  });
});

// The data-file cases of `pnpm run eval` (backend/eval/answer-cases.json) are
// also asserted here, so a wrong expectation cannot be recorded into the eval
// baseline unnoticed.
describe('answer-consistency · backend/eval/answer-cases.json', () => {
  const cases = JSON.parse(
    readFileSync(join(__dirname, '../../eval/answer-cases.json'), 'utf8'),
  ) as {
    id: string;
    analysis: string;
    rows: unknown[][];
    truncated?: boolean;
    expect: 'pass' | 'flagged';
  }[];
  it.each(cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const r = checkAnswerConsistency(c.analysis, c.rows, {
      truncated: c.truncated === true,
    });
    expect(r.flagged).toBe(c.expect === 'flagged');
  });
});
