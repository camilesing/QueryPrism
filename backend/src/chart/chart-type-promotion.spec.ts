import { promoteChart, promoteTableToSeries } from './chart-type-promotion';

const DAYS = ['2024-05-01', '2024-05-02', '2024-05-03'];
const threeDaySeries = (overrides?: {
  chartType?: string;
  suggested?: string;
  columns?: string[];
  rows?: unknown[][];
}) =>
  promoteTableToSeries(
    overrides?.chartType ?? 'table',
    overrides?.columns ?? ['stat_date', 'storage_gb'],
    overrides?.rows ?? DAYS.map((d, i) => [d, 100 + i]),
    // `in` rather than `??`: `{ suggested: undefined }` must reach the function
    // as "no suggestion", not fall back to 'line'.
    overrides && 'suggested' in overrides ? overrides.suggested : 'line',
  );

describe('promoteTableToSeries', () => {
  describe('promotes when the SQL round asked for an axis chart and the rows are a time series', () => {
    it('binds the date column to xField and the numeric column to yField', () => {
      expect(threeDaySeries()).toEqual({
        chartType: 'line',
        config: {
          xField: 'stat_date',
          yField: 'storage_gb',
          seriesField: null,
        },
      });
    });

    it.each(['bar', 'column', 'line'])('keeps the SQL round type %s', (t) => {
      expect(threeDaySeries({ suggested: t })?.chartType).toBe(t);
    });

    it('is case- and whitespace-tolerant on both types', () => {
      expect(
        threeDaySeries({ chartType: ' TABLE ', suggested: ' Line ' }),
      ).toEqual({
        chartType: 'line',
        config: {
          xField: 'stat_date',
          yField: 'storage_gb',
          seriesField: null,
        },
      });
    });

    it('finds the date column wherever it sits and skips it as a measure', () => {
      const out = threeDaySeries({
        columns: ['region', 'stat_date', 'storage_gb', 'file_count'],
        rows: DAYS.map((d, i) => ['cn-hangzhou', d, 100 + i, 7 + i]),
      });
      expect(out?.config).toEqual({
        xField: 'stat_date',
        yField: 'storage_gb',
        seriesField: null,
      });
    });

    it.each([
      ['Date instances', [new Date('2024-05-01'), new Date('2024-05-02')]],
      ['YYYY/MM/DD', ['2024/5/1', '2024/5/2']],
      ['YYYY.MM.DD', ['2024.05.01', '2024.05.02']],
      ['YYYY-MM month grain', ['2024-04', '2024-05']],
      ['date + time', ['2024-05-01 10:00:00', '2024-05-01 11:00:00']],
      [
        'ISO with offset',
        ['2024-05-01T10:00:00.123+08:00', '2024-05-02T10:00:00Z'],
      ],
    ])('accepts %s as the time axis', (_label, values) => {
      expect(
        threeDaySeries({ rows: values.map((v) => [v, 1]) })?.config.xField,
      ).toBe('stat_date');
    });

    it('accepts numeric strings (bigint / decimal columns) as the measure', () => {
      expect(
        threeDaySeries({
          rows: [
            ['2024-05-01', '12345678901234567890'],
            ['2024-05-02', '0'],
          ],
        })?.config.yField,
      ).toBe('storage_gb');
    });

    it('ignores null cells when classifying a column', () => {
      expect(
        threeDaySeries({
          rows: [
            ['2024-05-01', 10],
            ['2024-05-02', null],
            ['2024-05-03', 30],
          ],
        })?.config.yField,
      ).toBe('storage_gb');
    });

    it('takes two rows as the shortest series', () => {
      expect(
        threeDaySeries({
          rows: [
            ['2024-05-01', 1],
            ['2024-05-02', 2],
          ],
        }),
      ).not.toBeNull();
    });
  });

  describe('leaves the model answer alone otherwise', () => {
    it('returns null when the chart round already chose a graphic type', () => {
      expect(threeDaySeries({ chartType: 'line' })).toBeNull();
      expect(threeDaySeries({ chartType: 'pie' })).toBeNull();
    });

    it.each([undefined, '', 'table', 'pie', 'scatter'])(
      'returns null when the SQL round suggested %p',
      (suggested) => {
        expect(threeDaySeries({ suggested })).toBeNull();
      },
    );

    it('returns null for a single point or an empty result', () => {
      expect(threeDaySeries({ rows: [['2024-05-01', 1]] })).toBeNull();
      expect(threeDaySeries({ rows: [] })).toBeNull();
      expect(
        threeDaySeries({ columns: ['stat_date'], rows: DAYS.map((d) => [d]) }),
      ).toBeNull();
    });

    it('returns null when there is no date column (category + measure is not a trend)', () => {
      expect(
        threeDaySeries({
          columns: ['region', 'storage_gb'],
          rows: [
            ['cn-hangzhou', 10],
            ['cn-shanghai', 20],
          ],
        }),
      ).toBeNull();
    });

    it('returns null when there is no numeric column', () => {
      expect(
        threeDaySeries({
          columns: ['stat_date', 'note'],
          rows: [
            ['2024-05-01', 'ok'],
            ['2024-05-02', 'ok'],
          ],
        }),
      ).toBeNull();
    });

    it('returns null when the measure column is mixed with text', () => {
      expect(
        threeDaySeries({
          rows: [
            ['2024-05-01', 10],
            ['2024-05-02', 'n/a'],
          ],
        }),
      ).toBeNull();
    });

    it('returns null when the measure column is entirely null', () => {
      expect(
        threeDaySeries({
          rows: [
            ['2024-05-01', null],
            ['2024-05-02', undefined],
          ],
        }),
      ).toBeNull();
    });

    it('does not read a bare year or an integer yyyymmdd key as a date', () => {
      // Known limitation: both columns classify as numbers, so nothing is
      // promoted and the model's own choice stands.
      expect(
        threeDaySeries({
          rows: [
            [2023, 10],
            [2024, 20],
          ],
        }),
      ).toBeNull();
      expect(
        threeDaySeries({
          rows: [
            [20240501, 10],
            [20240502, 20],
          ],
        }),
      ).toBeNull();
    });
  });
});

describe('promoteChart', () => {
  const rows = DAYS.map((d, i) => [d, 100 + i]);
  const result = { columns: ['stat_date', 'storage_gb'], rows };

  it('returns the promoted answer with the model title kept and seriesField cleared', () => {
    const answer = promoteChart(
      { chartType: 'table', config: { title: '存储', seriesField: 'region' } },
      result,
      'line',
    );
    expect(answer).toEqual({
      chartType: 'line',
      config: {
        title: '存储',
        xField: 'stat_date',
        yField: 'storage_gb',
        seriesField: null,
      },
    });
  });

  it('returns the very same object when the rule does not fire', () => {
    const own = { chartType: 'table', config: { title: '存储' } };
    expect(promoteChart(own, result, 'table')).toBe(own);
    expect(promoteChart(own, result, undefined)).toBe(own);
    const graphic = { chartType: 'pie', config: { xField: 'a', yField: 'b' } };
    expect(promoteChart(graphic, result, 'line')).toBe(graphic);
  });
});
