import {
  CHART_STYLE_PROPS,
  boundFields,
  coerceColor,
  fieldsOfChartObject,
  isChartStyleEmpty,
  mergeChartStyle,
  normalizeChartStyle,
  renderChartBrief,
  renderChartSampleRows,
  renderChartStylePrompt,
  restyleTypeOptions,
  styleFamilyOf,
} from './chart-style';

describe('chart-style whitelist', () => {
  it('keeps only whitelisted, well-typed properties that apply to the type', () => {
    const style = normalizeChartStyle(
      {
        palette: ['#2563eb', '#0891B2'],
        radius: 8,
        lineWidth: 3, // line only — not a column property
        unknown: 1,
        label: { enabled: true, fontSize: 11, bogus: 'x' },
        legend: { position: 'right' },
        title: { visible: false },
      },
      'column',
    );
    expect(style).toEqual({
      palette: ['#2563EB', '#0891B2'],
      radius: 8,
      label: { enabled: true, fontSize: 11 },
      legend: { position: 'right' },
      title: { visible: false },
    });
    // non-objects and arrays are not a style
    expect(normalizeChartStyle('x', 'pie')).toEqual({});
    expect(normalizeChartStyle(['#fff'], 'pie')).toEqual({});
  });

  it('coerces colors: 3/6/8-digit hex to uppercase, plain names, nothing else', () => {
    expect(coerceColor('#abc')).toBe('#AABBCC');
    expect(coerceColor('#2563eb')).toBe('#2563EB');
    expect(coerceColor('#2563eb80')).toBe('#2563EB80');
    expect(coerceColor('Red')).toBe('red');
    expect(coerceColor('rgb(1,2,3)')).toBeUndefined();
    expect(coerceColor('url(x)')).toBeUndefined();
    expect(coerceColor(42)).toBeUndefined();
    expect(normalizeChartStyle({ background: 'transparent' }, 'line')).toEqual({
      background: 'transparent',
    });
    expect(normalizeChartStyle({ background: 'url(x)' }, 'line')).toEqual({});
  });

  it('clamps numbers into their range and drops non-numeric values', () => {
    const style = normalizeChartStyle(
      {
        radius: 999,
        opacity: 0,
        padding: '12',
        innerRadius: 0.5,
        smooth: 'yes',
      },
      'column',
    );
    expect(style).toEqual({ radius: 20, opacity: 0.1, padding: 12 });
    expect(normalizeChartStyle({ padding: 'wide' }, 'column')).toEqual({});
    expect(normalizeChartStyle({ stacked: true }, 'bar')).toEqual({
      stacked: true,
    });
    expect(
      normalizeChartStyle({ legend: { position: 'middle' } }, 'pie'),
    ).toEqual({});
  });

  it('dedupes and caps the palette', () => {
    const many = Array.from(
      { length: 20 },
      (_, i) => `#${i.toString(16).padStart(6, '0')}`,
    );
    const style = normalizeChartStyle(
      { palette: [...many, many[0], 'nope'] },
      'pie',
    );
    expect(style.palette).toHaveLength(12);
    expect(new Set(style.palette).size).toBe(12);
    expect(normalizeChartStyle({ palette: 'red' }, 'pie')).toEqual({});
    expect(normalizeChartStyle({ palette: ['nope'] }, 'pie')).toEqual({});
  });

  it('merge: null restores the default, an invalid value keeps the current one', () => {
    const base = { radius: 8, palette: ['#2563EB'], label: { enabled: true } };
    const merged = mergeChartStyle(
      base,
      {
        radius: null,
        palette: ['red', 'bad'],
        label: { enabled: 'x', color: '#111111' },
        opacity: 0.5,
      },
      'column',
    );
    expect(merged).toEqual({
      palette: ['red'],
      label: { enabled: true, color: '#111111' },
      opacity: 0.5,
    });
    // a group emptied by nulls disappears
    expect(
      mergeChartStyle(
        { label: { enabled: true } },
        { label: { enabled: null } },
        'column',
      ),
    ).toEqual({});
    expect(isChartStyleEmpty(mergeChartStyle({}, {}, 'column'))).toBe(true);
  });

  it('every property names a real path, a known type and a valid range', () => {
    for (const prop of CHART_STYLE_PROPS) {
      expect(prop.path.split('.').length).toBeLessThanOrEqual(2);
      if (prop.type === 'number') {
        expect(prop.min).toBeLessThan(prop.max as number);
      }
      if (prop.type === 'position')
        expect(prop.options?.length).toBeGreaterThan(0);
      expect(prop.types.length).toBeGreaterThan(0);
    }
  });

  it('the prompt lists only the properties of the type, with current values', () => {
    const text = renderChartStylePrompt(
      'line',
      normalizeChartStyle({ lineWidth: 4, radius: 9 }, 'line'),
    );
    expect(text).toContain(
      '- lineWidth (number 1-10 px): line stroke width — current: 4',
    );
    expect(text).toContain(
      '- smooth (boolean): draw a smooth curved line — current: default',
    );
    expect(text).toContain('— current: default');
    expect(text).not.toContain('radius');
    expect(text).not.toContain('innerRadius');
    expect(renderChartStylePrompt('pie', {})).toContain('innerRadius');
  });

  it('reads the bound fields of a chart object and cuts the sample to them', () => {
    const chart = {
      type: 'column',
      axis: {
        x: { name: '月', value: 'month' },
        y: [{ name: '销量', value: 'sales' }],
        series: { name: '区', value: 'region' },
      },
    };
    const fields = fieldsOfChartObject(chart);
    expect(fields).toEqual({ x: 'month', y: ['sales'], series: 'region' });
    expect(boundFields('column', fields)).toEqual(['month', 'sales', 'region']);
    expect(boundFields('pie', { y: ['sales'], series: 'region' })).toEqual([
      'sales',
      'region',
    ]);
    expect(
      fieldsOfChartObject({
        type: 'table',
        columns: [{ value: 'a' }, { value: 'b' }],
      }),
    ).toEqual({ x: undefined, y: [], series: undefined, columns: ['a', 'b'] });
    expect(boundFields('table', { columns: ['a'] })).toEqual(['a']);

    const rows = [
      { month: '2026-01', sales: 12, secret: 'hidden' },
      { month: 'x'.repeat(60), sales: null },
    ];
    const sample = renderChartSampleRows(rows, ['month', 'sales']);
    expect(sample).not.toContain('hidden');
    expect(JSON.parse(sample)).toHaveLength(2);
    expect(JSON.parse(sample)[0].month).toBe('2026-01');
    expect(JSON.parse(sample)[1].month).toHaveLength(40);
    expect(renderChartSampleRows(rows, [])).toBe('');
    expect(renderChartSampleRows([], ['month'])).toBe('');
  });

  it('renders the chart brief and resolves families / switch options', () => {
    expect(
      renderChartBrief({ type: 'pie', title: '份额', fields: { y: ['v'] } }),
    ).toBe('{"type":"pie","title":"份额","fields":{"y":["v"]}}');
    expect(styleFamilyOf(' Line ')).toBe('axis');
    expect(styleFamilyOf('pie')).toBe('pie');
    expect(styleFamilyOf('table')).toBe('table');
    expect(styleFamilyOf('radar')).toBeNull();
    expect(styleFamilyOf(7)).toBeNull();
    expect(restyleTypeOptions('bar')).toEqual(['bar', 'column', 'line']);
    expect(restyleTypeOptions('pie')).toEqual(['pie']);
    expect(restyleTypeOptions('table')).toEqual(['table']);
  });
});
