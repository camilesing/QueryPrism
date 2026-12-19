import {
  contrastRatio,
  mergeStyleTheme,
  normalizeStyleTheme,
  parseStyleThemeResult,
  relativeLuminance,
  renderThemeSchemaPrompt,
  resolveStyleTheme,
  themeContrastWarnings,
  themeToChartStyle,
  THEME_PROPS,
} from './style-theme';

const PORCELAIN = {
  colors: {
    background: '#F7F2EB',
    text: '#081F5C',
    muted: '#334EAC',
    faint: '#BAD6EB',
    grid: '#D0E3FF',
    data: ['#334EAC', '#7096D1', '#BAD6EB'],
    hero: '#081F5C',
  },
  typography: {
    fontFamily: 'Inter, system-ui, sans-serif',
    titleSize: 16,
    labelSize: 11,
  },
  shape: { barRadius: 6, lineWidth: 2, markerSize: 3, donutHole: 0.6 },
  chart: {
    background: 'transparent',
    gridVisible: true,
    labels: true,
    legendPosition: 'bottom',
    stacked: false,
    smooth: true,
  },
  dashboard: { background: '#F7F2EB' },
};

describe('normalizeStyleTheme', () => {
  it('keeps every whitelisted token and drops junk', () => {
    const out = normalizeStyleTheme({
      ...PORCELAIN,
      colors: {
        ...PORCELAIN.colors,
        extra: 'x',
        data: ['#334EAC', '#334EAC', 'nope', 'red'],
      },
      unknown: { nested: true },
      typography: {
        ...PORCELAIN.typography,
        fontFamily: 'Inter; background:url(x)',
      },
    });
    expect(out).not.toBeNull();
    expect(out!.theme.colors.data).toEqual(['#334EAC', 'red']);
    expect(out!.theme.typography!.fontFamily).toBeUndefined();
    expect(out!.theme.typography!.titleSize).toBe(16);
    expect((out!.theme as Record<string, unknown>).unknown).toBeUndefined();
    expect(out!.warnings).toEqual([]);
  });

  it('clamps numbers into range and rejects bad option values', () => {
    const out = normalizeStyleTheme({
      colors: PORCELAIN.colors,
      typography: { titleSize: 99, labelSize: 2, valueWeight: '700' },
      shape: { barRadius: -3, donutHole: 2 },
      chart: { legendPosition: 'middle', labels: 'yes' },
    });
    expect(out!.theme.typography).toEqual({
      titleSize: 32,
      labelSize: 8,
      valueWeight: 700,
    });
    expect(out!.theme.shape).toEqual({ barRadius: 0, donutHole: 0.9 });
    expect(out!.theme.chart).toBeUndefined();
  });

  it('is null without the required tokens', () => {
    expect(normalizeStyleTheme(null)).toBeNull();
    expect(normalizeStyleTheme([])).toBeNull();
    expect(
      normalizeStyleTheme({ colors: { text: '#000', data: ['#111'] } }),
    ).toBeNull();
    expect(
      normalizeStyleTheme({
        colors: { background: '#fff', text: '#000', data: [] },
      }),
    ).toBeNull();
    expect(
      normalizeStyleTheme({
        colors: { background: '#fff', text: '#000', data: ['junk'] },
      }),
    ).toBeNull();
  });
});

describe('mergeStyleTheme', () => {
  const base = normalizeStyleTheme(PORCELAIN)!.theme;

  it('applies a patch, drops on null, ignores invalid values', () => {
    const out = mergeStyleTheme(base, {
      colors: {
        background: '#1C1C1A',
        text: '#F0EFEB',
        hero: null,
        data: ['#F0EFEB'],
      },
      chart: { labels: false },
    })!;
    expect(out.theme.colors.background).toBe('#1C1C1A');
    expect(out.theme.colors.text).toBe('#F0EFEB');
    expect(out.theme.colors.hero).toBeUndefined();
    expect(out.theme.colors.data).toEqual(['#F0EFEB']);
    expect(out.theme.chart!.labels).toBe(false);
    expect(out.theme.chart!.gridVisible).toBe(true);
    expect(out.theme.typography!.titleSize).toBe(16);
    // An invalid patch value keeps the current one.
    const kept = mergeStyleTheme(base, {
      colors: { background: 'not-a-color' },
    })!;
    expect(kept.theme.colors.background).toBe('#F7F2EB');
  });

  it('is null when the patch removes a required token', () => {
    expect(mergeStyleTheme(base, { colors: { data: null } })).toBeNull();
  });

  it('without a base it behaves like normalize', () => {
    expect(mergeStyleTheme(undefined, PORCELAIN)!.theme).toEqual(base);
  });
});

describe('contrast', () => {
  it('computes WCAG luminance and ratio for hex colors only', () => {
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 5);
    expect(relativeLuminance('#FFFFFF')).toBeCloseTo(1, 5);
    expect(relativeLuminance('#FFF')).toBeCloseTo(1, 5);
    // 8-digit alpha colors coerceColor accepts are measured on their RGB channels
    expect(relativeLuminance('#00000080')).toBeCloseTo(0, 5);
    expect(relativeLuminance('#FFFFFFFF')).toBeCloseTo(1, 5);
    expect(relativeLuminance('white')).toBeNull();
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 0);
    expect(contrastRatio('#000', '#000')).toBeCloseTo(1, 5);
    expect(contrastRatio('red', '#000')).toBeNull();
  });

  it('flags text / muted / the primary data color below their gates, skips transparent', () => {
    // Porcelain's 2nd / 3rd series are light tints (below 3:1) on purpose —
    // only data[0] is gated.
    expect(
      themeContrastWarnings(normalizeStyleTheme(PORCELAIN)!.theme),
    ).toEqual([]);
    const dark = normalizeStyleTheme({
      colors: {
        background: '#1C1C1A',
        text: '#2E2D29',
        muted: '#55554F',
        data: ['#2A2925', '#F0EFEB'],
      },
    })!;
    expect(dark.warnings).toEqual([
      'text_low_contrast',
      'muted_low_contrast',
      'data_low_contrast',
    ]);
    // Named colors cannot be measured: no check, no warning (and a
    // transparent page background is not a theme — it is rejected).
    const named = normalizeStyleTheme({
      colors: { background: 'white', text: 'black', data: ['red'] },
    })!;
    expect(named.warnings).toEqual([]);
    expect(
      normalizeStyleTheme({
        colors: { background: 'transparent', text: '#000', data: ['#111'] },
      }),
    ).toBeNull();
  });
});

describe('themeToChartStyle / resolveStyleTheme', () => {
  const theme = normalizeStyleTheme(PORCELAIN)!.theme;

  it('maps roles onto the axis chart style', () => {
    expect(themeToChartStyle(theme, 'line')).toEqual({
      palette: ['#334EAC', '#7096D1', '#BAD6EB'],
      background: 'transparent',
      label: { enabled: true, fontSize: 11, color: '#081F5C' },
      axis: {
        labelFontSize: 11,
        labelColor: '#334EAC',
        lineColor: '#BAD6EB',
        gridColor: '#D0E3FF',
        gridVisible: true,
      },
      legend: { position: 'bottom' },
      title: { color: '#081F5C', fontSize: 16 },
      lineWidth: 2,
      pointSize: 3,
      smooth: true,
    });
  });

  it('maps bars and pie and leaves the table its title only', () => {
    expect(themeToChartStyle(theme, 'column')).toMatchObject({
      radius: 6,
      stacked: false,
      background: 'transparent',
    });
    expect(themeToChartStyle(theme, 'bar')).toMatchObject({ radius: 6 });
    expect(themeToChartStyle(theme, 'pie')).toMatchObject({ innerRadius: 0.6 });
    expect(themeToChartStyle(theme, 'pie')).not.toHaveProperty('radius');
    expect(themeToChartStyle(theme, 'table')).toEqual({
      title: { color: '#081F5C', fontSize: 16 },
    });
  });

  it('falls back surface → background and faint → grid', () => {
    const minimal = normalizeStyleTheme({
      colors: {
        background: '#FFF',
        surface: '#EEE',
        text: '#111',
        faint: '#CCC',
        data: ['#123456'],
      },
    })!.theme;
    expect(themeToChartStyle(minimal, 'line').background).toBe('#EEEEEE');
    expect(themeToChartStyle(minimal, 'line').axis).toEqual({
      labelColor: '#111111',
      lineColor: '#CCCCCC',
      gridColor: '#CCCCCC',
    });
    const resolved = resolveStyleTheme(minimal);
    expect(Object.keys(resolved).sort()).toEqual([
      'bar',
      'column',
      'line',
      'pie',
      'table',
    ]);
  });
});

describe('prompt rendering + parsing', () => {
  it('renders every token with its shape and marks the required ones', () => {
    const text = renderThemeSchemaPrompt();
    expect(text).toContain(
      '- colors.background (color) REQUIRED: page and card background',
    );
    expect(text).toContain('- colors.data (array of 1-12 colors) REQUIRED');
    expect(text).toContain('- typography.titleSize (number 12-32 px)');
    expect(text).toContain(
      '- chart.legendPosition (one of top|bottom|left|right)',
    );
    expect(text.split('\n')).toHaveLength(THEME_PROPS.length);
  });

  it('parses {name, theme}, a bare theme and fenced prose; null without a theme', () => {
    const a = parseStyleThemeResult(
      'Sure! ```json\n{"name":"青瓷蓝","theme":{"colors":{"background":"#F7F2EB","text":"#081F5C","data":["#334EAC"]}}}\n```',
    );
    expect(a!.name).toBe('青瓷蓝');
    expect(a!.theme.colors.data).toEqual(['#334EAC']);
    const b = parseStyleThemeResult(
      '{"colors":{"background":"#fff","text":"#000","data":["#111"]}}',
    );
    expect(b!.name).toBe('');
    expect(b!.theme.colors.background).toBe('#FFFFFF');
    expect(
      parseStyleThemeResult('{"name":"x","theme":{"colors":{"text":"#000"}}}'),
    ).toBeNull();
    expect(parseStyleThemeResult('no json here')).toBeNull();
  });
});
