// chart-style — the single source of truth for what a "chart style" is.
//
// A chart object (the JSON the frontend renders — `ChatRecord.chart`, a
// dashboard view's `chart`) carries its appearance next to its data binding:
//
//   { type, title, axis | columns, style: ChartStyle }
//
// `style` is a small declarative object: every key is whitelisted in
// CHART_STYLE_PROPS (path, value type, range, applicable chart types). The
// SAME list drives the LLM restyle prompt, the server-side normalizer that
// sanitizes whatever the model (or a client) returns, and — as a hand-kept
// mirror — the property editors of the frontend StylePanel
// (frontend/src/components/chart-style/chart-style.ts).
//
// Field bindings (axis / columns), data and SQL are never part of the style:
// a restyle may only change how the bound fields look, the chart's title and
// — inside one family — its type (bar / column / line).
//
// Known limitations: the frontend mirror is synchronized by hand — a property
// added here without a renderer there is stored but not drawn; the `table`
// type only styles its title (S2 theming is not mapped).

export const CHART_STYLE_TYPES = [
  'table',
  'bar',
  'column',
  'line',
  'pie',
] as const;
export type ChartStyleType = (typeof CHART_STYLE_TYPES)[number];

export const LEGEND_POSITIONS = ['top', 'bottom', 'left', 'right'] as const;
export type LegendPosition = (typeof LEGEND_POSITIONS)[number];

/** Chart families: a restyle may switch the type only inside one family. */
export type ChartFamily = 'axis' | 'pie' | 'table';

export type ChartStylePropType =
  | 'palette'
  | 'color'
  | 'background'
  | 'number'
  | 'boolean'
  | 'position';

export interface ChartStyleProp {
  /** Dotted path into the ChartStyle object ('label.enabled'). */
  path: string;
  type: ChartStylePropType;
  /** Prompt-facing English label. */
  label: string;
  /** Chart types the property applies to. */
  types: readonly ChartStyleType[];
  min?: number;
  max?: number;
  unit?: string;
  options?: readonly string[];
}

/** The declarative appearance of a chart. Every key is optional: an absent
 *  key means "the renderer default". */
export interface ChartStyle {
  /** Series colors; the first entry colors a single-series chart. */
  palette?: string[];
  /** Plot background: a color or 'transparent'. */
  background?: string;
  padding?: number;
  /** Bar / column corner radius (px). */
  radius?: number;
  /** Bar / column fill opacity. */
  opacity?: number;
  /** Grouped bars: stacked (true) or side by side (false). */
  stacked?: boolean;
  lineWidth?: number;
  smooth?: boolean;
  /** Marker size on a line; 0 hides the markers. */
  pointSize?: number;
  /** Donut hole of a pie; 0 = a full pie. */
  innerRadius?: number;
  outerRadius?: number;
  label?: { enabled?: boolean; fontSize?: number; color?: string };
  axis?: {
    labelFontSize?: number;
    labelColor?: string;
    lineColor?: string;
    gridColor?: string;
    gridVisible?: boolean;
  };
  legend?: { enabled?: boolean; position?: LegendPosition };
  title?: { visible?: boolean; fontSize?: number; color?: string };
}

/** What one restyle round decided for a chart. */
export interface RestyleOutcome {
  type: ChartStyleType;
  title: string;
  style: ChartStyle;
}

/** The chart's data binding — what the prompt may name, never change. */
export interface ChartFields {
  x?: string;
  y?: string[];
  series?: string;
  columns?: string[];
}

const ALL: readonly ChartStyleType[] = CHART_STYLE_TYPES;
const SHAPES: readonly ChartStyleType[] = ['bar', 'column', 'line', 'pie'];
const AXES: readonly ChartStyleType[] = ['bar', 'column', 'line'];
const BARS: readonly ChartStyleType[] = ['bar', 'column'];

/** Most colors one palette may carry. */
export const PALETTE_MAX = 12;

export const CHART_STYLE_PROPS: readonly ChartStyleProp[] = [
  {
    path: 'title.visible',
    type: 'boolean',
    label: 'show the chart title',
    types: ALL,
  },
  {
    path: 'title.fontSize',
    type: 'number',
    label: 'chart title font size',
    types: ALL,
    min: 12,
    max: 24,
    unit: 'px',
  },
  {
    path: 'title.color',
    type: 'color',
    label: 'chart title text color',
    types: ALL,
  },
  {
    path: 'palette',
    type: 'palette',
    label: 'series colors; the first entry colors a single-series chart',
    types: SHAPES,
  },
  {
    path: 'background',
    type: 'background',
    label: 'plot background color, or transparent',
    types: SHAPES,
  },
  {
    path: 'padding',
    type: 'number',
    label: 'padding around the plot',
    types: SHAPES,
    min: 0,
    max: 80,
    unit: 'px',
  },
  {
    path: 'label.enabled',
    type: 'boolean',
    label: 'show data labels on the marks',
    types: SHAPES,
  },
  {
    path: 'label.fontSize',
    type: 'number',
    label: 'data label font size',
    types: SHAPES,
    min: 8,
    max: 24,
    unit: 'px',
  },
  {
    path: 'label.color',
    type: 'color',
    label: 'data label text color',
    types: SHAPES,
  },
  {
    path: 'axis.labelFontSize',
    type: 'number',
    label: 'axis tick label font size',
    types: AXES,
    min: 8,
    max: 20,
    unit: 'px',
  },
  {
    path: 'axis.labelColor',
    type: 'color',
    label: 'axis tick label color',
    types: AXES,
  },
  {
    path: 'axis.lineColor',
    type: 'color',
    label: 'axis line color',
    types: AXES,
  },
  {
    path: 'axis.gridColor',
    type: 'color',
    label: 'grid line color',
    types: AXES,
  },
  {
    path: 'axis.gridVisible',
    type: 'boolean',
    label: 'draw grid lines',
    types: AXES,
  },
  {
    path: 'legend.enabled',
    type: 'boolean',
    label: 'show the legend (grouped charts only)',
    types: SHAPES,
  },
  {
    path: 'legend.position',
    type: 'position',
    label: 'legend position',
    types: SHAPES,
    options: LEGEND_POSITIONS,
  },
  {
    path: 'radius',
    type: 'number',
    label: 'bar corner radius',
    types: BARS,
    min: 0,
    max: 20,
    unit: 'px',
  },
  {
    path: 'opacity',
    type: 'number',
    label: 'bar fill opacity',
    types: BARS,
    min: 0.1,
    max: 1,
  },
  {
    path: 'stacked',
    type: 'boolean',
    label: 'stack grouped bars instead of placing them side by side',
    types: BARS,
  },
  {
    path: 'lineWidth',
    type: 'number',
    label: 'line stroke width',
    types: ['line'],
    min: 1,
    max: 10,
    unit: 'px',
  },
  {
    path: 'smooth',
    type: 'boolean',
    label: 'draw a smooth curved line',
    types: ['line'],
  },
  {
    path: 'pointSize',
    type: 'number',
    label: 'marker size on the line (0 hides the markers)',
    types: ['line'],
    min: 0,
    max: 8,
    unit: 'px',
  },
  {
    path: 'innerRadius',
    type: 'number',
    label: 'donut hole of a pie (0 = a full pie)',
    types: ['pie'],
    min: 0,
    max: 0.9,
  },
  {
    path: 'outerRadius',
    type: 'number',
    label: 'pie outer radius',
    types: ['pie'],
    min: 0.5,
    max: 1,
  },
];

// --- value coercion -------------------------------------------------------

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** The CSS color keywords (lower-case). An allowlist, not a shape test:
 *  "nope" is shaped like a color name but is not one. */
const NAMED_COLORS = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue ' +
    'blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue ' +
    'cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey ' +
    'darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon ' +
    'darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
    'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen ' +
    'fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew ' +
    'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen ' +
    'lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray ' +
    'lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue ' +
    'lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen ' +
    'maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen ' +
    'mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue ' +
    'mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange ' +
    'orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip ' +
    'peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown ' +
    'royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver ' +
    'skyblue slateblue slategray slategrey snow springgreen steelblue tan teal ' +
    'thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'
  ).split(' '),
);

/** A CSS color the canvas renderer accepts: #RGB / #RRGGBB / #RRGGBBAA or a
 *  CSS color keyword ("red"). Hex is expanded to uppercase #RRGGBB[AA] so
 *  equal colors compare equal; anything else (rgb(), spaces, url()) →
 *  undefined. */
export function coerceColor(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (HEX_COLOR.test(s)) {
    const hex = s.slice(1);
    const full =
      hex.length === 3
        ? hex
            .split('')
            .map((c) => c + c)
            .join('')
        : hex;
    const rgb = full.slice(0, 6).toUpperCase();
    return hex.length === 8
      ? `#${rgb}${full.slice(6).toUpperCase()}`
      : `#${rgb}`;
  }
  const lower = s.toLowerCase();
  return NAMED_COLORS.has(lower) ? lower : undefined;
}

function coerceNumber(
  v: unknown,
  min: number,
  max: number,
): number | undefined {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && v.trim() !== ''
        ? Number(v)
        : Number.NaN;
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
}

function coercePalette(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v) {
    const color = coerceColor(item);
    if (color && !out.includes(color)) out.push(color);
    if (out.length >= PALETTE_MAX) break;
  }
  return out.length > 0 ? out : undefined;
}

function coerceProp(prop: ChartStyleProp, raw: unknown): unknown {
  switch (prop.type) {
    case 'color':
      return coerceColor(raw);
    case 'background':
      return raw === 'transparent' ? 'transparent' : coerceColor(raw);
    case 'number':
      return coerceNumber(raw, prop.min ?? -Infinity, prop.max ?? Infinity);
    case 'boolean':
      return typeof raw === 'boolean' ? raw : undefined;
    case 'position':
      return typeof raw === 'string' && (prop.options ?? []).includes(raw)
        ? raw
        : undefined;
    case 'palette':
      return coercePalette(raw);
  }
}

// --- dotted-path access (the schema only ever needs two levels) -----------

type Raw = Record<string, unknown>;

function readPath(src: Raw, path: string): unknown {
  const [head, ...rest] = path.split('.');
  let cur: unknown = src[head];
  for (const key of rest) {
    if (cur == null || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    cur = (cur as Raw)[key];
  }
  return cur;
}

/** True when the path's key exists (even with a null value) in `src`. */
function hasPath(src: Raw, path: string): boolean {
  const [head, ...rest] = path.split('.');
  if (!Object.prototype.hasOwnProperty.call(src, head)) return false;
  if (rest.length === 0) return true;
  const next = src[head];
  return (
    next != null &&
    typeof next === 'object' &&
    !Array.isArray(next) &&
    hasPath(next as Raw, rest.join('.'))
  );
}

function writePath(target: ChartStyle, path: string, value: unknown): void {
  const [head, key] = path.split('.');
  if (key === undefined) {
    (target as Raw)[head] = value;
    return;
  }
  const group = ((target as Raw)[head] ?? {}) as Raw;
  group[key] = value;
  (target as Raw)[head] = group;
}

function deletePath(target: ChartStyle, path: string): void {
  const [head, key] = path.split('.');
  if (key === undefined) {
    delete (target as Raw)[head];
    return;
  }
  const group = (target as Raw)[head];
  if (group == null || typeof group !== 'object') return;
  delete (group as Raw)[key];
  if (Object.keys(group).length === 0) delete (target as Raw)[head];
}

// --- public API -----------------------------------------------------------

/** Family of a chart type; null for a type that cannot be restyled. */
export function styleFamilyOf(type: unknown): ChartFamily | null {
  const t = typeof type === 'string' ? type.trim().toLowerCase() : '';
  if ((AXES as readonly string[]).includes(t)) return 'axis';
  if (t === 'pie') return 'pie';
  if (t === 'table') return 'table';
  return null;
}

/** The types a restyle of `type` may switch to (same family only). */
export function restyleTypeOptions(type: ChartStyleType): ChartStyleType[] {
  switch (styleFamilyOf(type)) {
    case 'axis':
      return ['bar', 'column', 'line'];
    case 'pie':
      return ['pie'];
    default:
      return ['table'];
  }
}

/** Keep only the whitelisted, well-typed properties that apply to `type`.
 *  Unknown keys and wrong types are dropped — never guessed; numeric values
 *  outside the allowed range are clamped into it (coerceNumber). This is the
 *  boundary for everything a model or a client sends. */
export function normalizeChartStyle(
  input: unknown,
  type: ChartStyleType,
): ChartStyle {
  const out: ChartStyle = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  const src = input as Raw;
  for (const prop of CHART_STYLE_PROPS) {
    if (!prop.types.includes(type)) continue;
    if (!hasPath(src, prop.path)) continue;
    const value = coerceProp(prop, readPath(src, prop.path));
    if (value !== undefined) writePath(out, prop.path, value);
  }
  return out;
}

/** Apply a partial style to `base`: a null value restores the default of
 *  that property, an invalid value is ignored (the current one is kept), and
 *  properties that do not apply to `type` are dropped. */
export function mergeChartStyle(
  base: ChartStyle | undefined,
  patch: unknown,
  type: ChartStyleType,
): ChartStyle {
  const out = normalizeChartStyle(base ?? {}, type);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
  const src = patch as Raw;
  for (const prop of CHART_STYLE_PROPS) {
    if (!prop.types.includes(type) || !hasPath(src, prop.path)) continue;
    const raw = readPath(src, prop.path);
    if (raw === null || raw === undefined) {
      deletePath(out, prop.path);
      continue;
    }
    const value = coerceProp(prop, raw);
    if (value !== undefined) writePath(out, prop.path, value);
  }
  return out;
}

export function isChartStyleEmpty(style: ChartStyle): boolean {
  return Object.keys(style).length === 0;
}

/** The editable properties of `type` for the restyle prompt: one line per
 *  property with its value shape and current value. */
export function renderChartStylePrompt(
  type: ChartStyleType,
  style: ChartStyle,
): string {
  return CHART_STYLE_PROPS.filter((p) => p.types.includes(type))
    .map((p) => {
      const current = readPath(style as unknown as Raw, p.path);
      const shape =
        p.type === 'number'
          ? `number ${p.min}-${p.max}${p.unit ? ' ' + p.unit : ''}`
          : p.type === 'palette'
            ? 'array of colors'
            : p.type === 'position'
              ? `one of ${(p.options ?? []).join('|')}`
              : p.type === 'background'
                ? 'color or transparent'
                : p.type;
      const shown = current === undefined ? 'default' : JSON.stringify(current);
      return `- ${p.path} (${shape}): ${p.label} — current: ${shown}`;
    })
    .join('\n');
}

/** The bound fields of a chart object (`{type, axis | columns}`) — the
 *  names the prompt may quote and the sample rows are cut down to. */
export function fieldsOfChartObject(
  chart: Record<string, unknown>,
): ChartFields {
  const axis = (chart.axis ?? {}) as Record<string, unknown>;
  const value = (v: unknown): string | undefined =>
    v != null &&
    typeof v === 'object' &&
    typeof (v as { value?: unknown }).value === 'string'
      ? (v as { value: string }).value
      : undefined;
  const y = Array.isArray(axis.y) ? axis.y.map(value) : [value(axis.y)];
  const fields: ChartFields = {
    x: value(axis.x),
    y: y.filter((v): v is string => v !== undefined),
    series: value(axis.series),
  };
  if (Array.isArray(chart.columns)) {
    fields.columns = chart.columns
      .map(value)
      .filter((v): v is string => v !== undefined);
  }
  return fields;
}

/** The bound field names of a chart type, in prompt order. */
export function boundFields(
  type: ChartStyleType,
  fields?: ChartFields,
): string[] {
  if (styleFamilyOf(type) === 'table') return [...(fields?.columns ?? [])];
  const out: string[] = [];
  if (styleFamilyOf(type) === 'axis' && fields?.x) out.push(fields.x);
  out.push(...(fields?.y ?? []));
  if (fields?.series) out.push(fields.series);
  return out;
}

/** The chart as the prompt may see it: type, title and bound field names. */
export function renderChartBrief(chart: {
  type: ChartStyleType;
  title: string;
  fields?: ChartFields;
}): string {
  return JSON.stringify({
    type: chart.type,
    title: chart.title,
    fields: chart.fields ?? {},
  });
}

/** A bounded preview of the plotted data: only the bound fields, at most
 *  `maxRows` rows, every value cut to 40 characters. Returns '' when there
 *  is nothing to show. */
export function renderChartSampleRows(
  rows: ReadonlyArray<Record<string, unknown>>,
  fields: string[],
  maxRows = 10,
): string {
  const wanted = fields.filter((f) => typeof f === 'string' && f !== '');
  if (rows.length === 0 || wanted.length === 0) return '';
  const sample = rows.slice(0, maxRows).map((row) => {
    const out: Record<string, unknown> = {};
    for (const key of wanted) {
      if (!(key in row)) continue;
      const value = row[key];
      out[key] =
        typeof value === 'string' ? value.slice(0, 40) : (value ?? null);
    }
    return out;
  });
  return JSON.stringify(sample);
}
