import { flagContradictoryNumbers } from './analysis-number-check';

describe('flagContradictoryNumbers', () => {
  const rows: unknown[][] = [
    [1, '张三', 12500.5],
    [2, '李四', 9800],
    [3, '王五', 7200],
  ];

  it('passes when every cited number exists in the rows', () => {
    expect(
      flagContradictoryNumbers(
        '销售额最高的是张三，金额为 12,500.5 元；李四为 9800 元。',
        rows,
      ),
    ).toEqual([]);
  });

  it('tolerates rounding within 0.5%', () => {
    expect(
      flagContradictoryNumbers('总销售额约 12506 元，环比上升。', rows),
    ).toEqual([]);
  });

  it('flags numbers no cell supports', () => {
    const out = flagContradictoryNumbers(
      '7 月总销售额高达 88888 元，表现优异。',
      rows,
    );
    expect(out).toEqual([{ value: '88888' }]);
  });

  it('ignores percentages, years and single digits', () => {
    expect(
      flagContradictoryNumbers('2024 年增长率 35%，3 家门店中排名首位。', rows),
    ).toEqual([]);
  });

  it('returns [] when there are no rows to check against', () => {
    expect(flagContradictoryNumbers('总计 88888 元', undefined)).toEqual([]);
    expect(flagContradictoryNumbers('总计 88888 元', [])).toEqual([]);
  });

  it('parses string cells that look numeric', () => {
    const strRows: unknown[][] = [['12500.5', '备注']];
    expect(flagContradictoryNumbers('销售额 12500.5 元。', strRows)).toEqual(
      [],
    );
    expect(flagContradictoryNumbers('销售额 99999 元。', strRows)).toEqual([
      { value: '99999' },
    ]);
  });

  it('caps the warning list at five', () => {
    const text = '数字 11111、22222、33333、44444、55555、66666 都很奇怪。';
    expect(flagContradictoryNumbers(text, rows)).toHaveLength(5);
  });
});
