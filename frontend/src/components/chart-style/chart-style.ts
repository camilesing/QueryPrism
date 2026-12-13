// chart-style — frontend half of the chart style layer.
//
// The contract is owned by the backend (backend/src/chart/chart-style.ts): the
// same property paths, value types and ranges are mirrored here BY HAND to
// drive the StylePanel editors and the G2 renderer. The server normalizes
// whatever the model or a client sends; `resolveChartStyle` only tolerates junk
// that reaches the renderer from an old record or a hand-edited dashboard.
//
// A chart object carries its appearance next to its data binding:
//   { type, title, axis | columns, style: ChartStyle }
// The same shape is used by a chat record (`record.chart`) and a dashboard
// view (`canvasViewInfo[id].chart`), so one restyle flow serves both.
//
// Known limitation: the mirror is synchronized by hand — a property added on
// the server without an editor / renderer here is stored but not drawn.
import type { ChartTypes } from '@/views/chat/component/BaseChart.ts'

export type ChartStyleType = Extract<ChartTypes, 'table' | 'bar' | 'column' | 'line' | 'pie'>

export type LegendPosition = 'top' | 'bottom' | 'left' | 'right'

/** The declarative appearance of a chart; an absent key = renderer default. */
export interface ChartStyle {
  palette?: string[]
  background?: string
  padding?: number
  radius?: number
  opacity?: number
  stacked?: boolean
  lineWidth?: number
  smooth?: boolean
  pointSize?: number
  innerRadius?: number
  outerRadius?: number
  label?: { enabled?: boolean; fontSize?: number; color?: string }
  axis?: {
    labelFontSize?: number
    labelColor?: string
    lineColor?: string
    gridColor?: string
    gridVisible?: boolean
  }
  legend?: { enabled?: boolean; position?: LegendPosition }
  title?: { visible?: boolean; fontSize?: number; color?: string }
}

export type ChartStylePropType =
  'palette' | 'color' | 'background' | 'number' | 'boolean' | 'position'

interface Word {
  zh: string
  en: string
}

export interface ChartStyleProp {
  /** Dotted path into the ChartStyle object ('label.enabled'). */
  path: string
  type: ChartStylePropType
  label: Word
  types: ChartStyleType[]
  min?: number
  max?: number
  step?: number
  unit?: string
  options?: Array<{ value: string; label: Word }>
}

const ALL: ChartStyleType[] = ['table', 'bar', 'column', 'line', 'pie']
const SHAPES: ChartStyleType[] = ['bar', 'column', 'line', 'pie']
const AXES: ChartStyleType[] = ['bar', 'column', 'line']
const BARS: ChartStyleType[] = ['bar', 'column']

const POSITIONS: Array<{ value: string; label: Word }> = [
  { value: 'top', label: { zh: '上', en: 'Top' } },
  { value: 'bottom', label: { zh: '下', en: 'Bottom' } },
  { value: 'left', label: { zh: '左', en: 'Left' } },
  { value: 'right', label: { zh: '右', en: 'Right' } },
]

/** The property list of the backend whitelist, in the same order. */
export const CHART_STYLE_PROPS: ChartStyleProp[] = [
  {
    path: 'palette',
    type: 'palette',
    label: { zh: '配色', en: 'Palette' },
    types: SHAPES,
  },
  {
    path: 'background',
    type: 'background',
    label: { zh: '背景', en: 'Background' },
    types: SHAPES,
  },
  {
    path: 'padding',
    type: 'number',
    label: { zh: '内边距', en: 'Padding' },
    types: SHAPES,
    min: 0,
    max: 80,
    step: 1,
    unit: 'px',
  },
  {
    path: 'label.enabled',
    type: 'boolean',
    label: { zh: '显示数据标签', en: 'Data labels' },
    types: SHAPES,
  },
  {
    path: 'label.fontSize',
    type: 'number',
    label: { zh: '标签字号', en: 'Label font size' },
    types: SHAPES,
    min: 8,
    max: 24,
    step: 1,
    unit: 'px',
  },
  {
    path: 'label.color',
    type: 'color',
    label: { zh: '标签颜色', en: 'Label color' },
    types: SHAPES,
  },
  {
    path: 'axis.labelFontSize',
    type: 'number',
    label: { zh: '坐标轴字号', en: 'Axis font size' },
    types: AXES,
    min: 8,
    max: 20,
    step: 1,
    unit: 'px',
  },
  {
    path: 'axis.labelColor',
    type: 'color',
    label: { zh: '坐标轴文字颜色', en: 'Axis label color' },
    types: AXES,
  },
  {
    path: 'axis.lineColor',
    type: 'color',
    label: { zh: '坐标轴线颜色', en: 'Axis line color' },
    types: AXES,
  },
  {
    path: 'axis.gridColor',
    type: 'color',
    label: { zh: '网格线颜色', en: 'Grid color' },
    types: AXES,
  },
  {
    path: 'axis.gridVisible',
    type: 'boolean',
    label: { zh: '显示网格线', en: 'Grid lines' },
    types: AXES,
  },
  {
    path: 'legend.enabled',
    type: 'boolean',
    label: { zh: '显示图例', en: 'Legend' },
    types: SHAPES,
  },
  {
    path: 'legend.position',
    type: 'position',
    label: { zh: '图例位置', en: 'Legend position' },
    types: SHAPES,
    options: POSITIONS,
  },
  {
    path: 'radius',
    type: 'number',
    label: { zh: '圆角', en: 'Bar radius' },
    types: BARS,
    min: 0,
    max: 20,
    step: 1,
    unit: 'px',
  },
  {
    path: 'opacity',
    type: 'number',
    label: { zh: '透明度', en: 'Bar opacity' },
    types: BARS,
    min: 0.1,
    max: 1,
    step: 0.05,
  },
  {
    path: 'stacked',
    type: 'boolean',
    label: { zh: '堆叠', en: 'Stacked bars' },
    types: BARS,
  },
  {
    path: 'lineWidth',
    type: 'number',
    label: { zh: '线宽', en: 'Line width' },
    types: ['line'],
    min: 1,
    max: 10,
    step: 1,
    unit: 'px',
  },
  {
    path: 'smooth',
    type: 'boolean',
    label: { zh: '平滑曲线', en: 'Smooth line' },
    types: ['line'],
  },
  {
    path: 'pointSize',
    type: 'number',
    label: { zh: '标记大小', en: 'Marker size' },
    types: ['line'],
    min: 0,
    max: 8,
    step: 0.5,
    unit: 'px',
  },
  {
    path: 'innerRadius',
    type: 'number',
    label: { zh: '环内径', en: 'Donut hole' },
    types: ['pie'],
    min: 0,
    max: 0.9,
    step: 0.05,
  },
  {
    path: 'outerRadius',
    type: 'number',
    label: { zh: '外径', en: 'Pie radius' },
    types: ['pie'],
    min: 0.5,
    max: 1,
    step: 0.05,
  },
  {
    path: 'title.visible',
    type: 'boolean',
    label: { zh: '显示标题', en: 'Show title' },
    types: ALL,
  },
  {
    path: 'title.fontSize',
    type: 'number',
    label: { zh: '标题字号', en: 'Title font size' },
    types: ALL,
    min: 12,
    max: 24,
    step: 1,
    unit: 'px',
  },
  {
    path: 'title.color',
    type: 'color',
    label: { zh: '标题颜色', en: 'Title color' },
    types: ALL,
  },
]

export function isChartStyleType(value: unknown): value is ChartStyleType {
  return typeof value === 'string' && (ALL as string[]).includes(value)
}

/** Family of a chart type — a restyle may switch the type only inside one. */
export function chartFamilyOf(type: unknown): 'axis' | 'pie' | 'table' | null {
  if ((AXES as string[]).includes(type as string)) return 'axis'
  if (type === 'pie') return 'pie'
  if (type === 'table') return 'table'
  return null
}

export function propsForType(type: ChartStyleType): ChartStyleProp[] {
  return CHART_STYLE_PROPS.filter((p) => p.types.includes(type))
}

export function emptyStyle(style: ChartStyle | null | undefined): boolean {
  return !style || Object.keys(style).length === 0
}

// --- dotted-path access (two levels at most) ------------------------------

type Raw = Record<string, unknown>

export function getStyleValue(style: ChartStyle | null | undefined, path: string): unknown {
  const [head, key] = path.split('.')
  const group = (style as Raw | null | undefined)?.[head]
  return key === undefined ? group : (group as Raw | undefined)?.[key]
}

/** Immutable update: returns a NEW style with `path` set to `value` (a null /
 *  undefined value deletes the key; an emptied group is removed). */
export function setStyleValue(style: ChartStyle, path: string, value: unknown): ChartStyle {
  const [head, key] = path.split('.')
  const next: Raw = { ...style }
  if (key === undefined) {
    if (value === null || value === undefined) delete next[head]
    else next[head] = value
    return next as ChartStyle
  }
  const group: Raw = { ...((next[head] as Raw | undefined) ?? {}) }
  if (value === null || value === undefined) delete group[key]
  else group[key] = value
  if (Object.keys(group).length === 0) delete next[head]
  else next[head] = group
  return next as ChartStyle
}

// --- tolerant sanitizer for the renderer ----------------------------------

function colorOk(v: unknown): v is string {
  return typeof v === 'string' && (/^#[0-9a-f]{3,8}$/i.test(v) || /^[a-z]{3,20}$/i.test(v))
}

/** Keep the whitelisted properties of `type` that are well-typed; clamp the
 *  numbers into range. The server already normalized what it produced — this
 *  only guards the renderer against junk from old or hand-edited data. */
export function resolveChartStyle(raw: unknown, type: ChartStyleType): ChartStyle {
  const out: ChartStyle = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const src = raw as Raw
  for (const prop of propsForType(type)) {
    const value = getStyleValue(src as ChartStyle, prop.path)
    if (value === undefined || value === null) continue
    let kept: unknown
    if (prop.type === 'number') {
      const n = typeof value === 'number' ? value : Number(value)
      kept = Number.isFinite(n) ? Math.min(prop.max ?? n, Math.max(prop.min ?? n, n)) : undefined
    } else if (prop.type === 'boolean') {
      kept = typeof value === 'boolean' ? value : undefined
    } else if (prop.type === 'position') {
      kept = prop.options?.some((o) => o.value === value) ? value : undefined
    } else if (prop.type === 'palette') {
      const list = Array.isArray(value) ? value.filter((c) => colorOk(c)) : []
      kept = list.length > 0 ? Array.from(new Set<string>(list)).slice(0, 12) : undefined
    } else if (prop.type === 'background') {
      kept = value === 'transparent' || colorOk(value) ? value : undefined
    } else {
      kept = colorOk(value) ? value : undefined
    }
    if (kept !== undefined) {
      Object.assign(out, setStyleValue(out, prop.path, kept))
    }
  }
  return out
}

/** The slots G2's categorical scale reads (theme key `category10`). */
export const PALETTE_SLOTS = 10
/** A palette shorter than this gets the panel's "extra series are derived"
 *  hint — the common series count of a grouped chart. */
export const PALETTE_RECOMMENDED = 6

type Hsl = [hue: number, saturation: number, lightness: number]

/** `#rgb` / `#rrggbb` / `#rrggbbaa` → HSL (0–360 / 0–100 / 0–100), alpha
 *  ignored; null for anything else (a CSS name cannot be re-shaded). */
export function hexToHsl(color: string): Hsl | null {
  let hex = color
  const short = /^#([0-9a-f]{3})$/i.exec(hex)
  if (short) hex = '#' + [...short[1]].map((ch) => ch + ch).join('')
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(hex)
  if (!m) return null
  const [r, g, b] = [
    Number.parseInt(m[1], 16) / 255,
    Number.parseInt(m[2], 16) / 255,
    Number.parseInt(m[3], 16) / 255,
  ]
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l * 100]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h =
    max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [h * 60, s * 100, l * 100]
}

export function hslToHex(h: number, s: number, l: number): string {
  const sat = s / 100
  const light = l / 100
  const to255 = (v: number): string =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, '0')
  if (sat === 0) return '#' + to255(light).repeat(3)
  const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat
  const p = 2 * light - q
  const hue = (t: number): number => {
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  const base = h / 360
  return '#' + to255(hue(base + 1 / 3)) + to255(hue(base)) + to255(hue(base - 1 / 3))
}

/** `base` re-shaded for the `ring`-th pass over a palette: lightness
 *  stepped up / down alternately (±18 %, then ±30 %) and the hue drifted 15°
 *  per pass, so a slot beyond the palette's own colors never repeats one of
 *  them (and never washes out to near-black / near-white). A color that is
 *  not a hex value is returned as is. */
export function deriveColor(base: string, ring: number): string {
  const hsl = hexToHsl(base)
  if (!hsl || ring <= 0) return base
  const delta = 12 * Math.min(2, Math.ceil(ring / 2)) + 6
  const [h, s, l] = hsl
  const lightness = Math.min(92, Math.max(8, l + (ring % 2 === 1 ? delta : -delta)))
  // a near-gray base has no hue to drift: a faint tint keeps its derived
  // colors apart instead of collapsing onto the same gray
  const saturation = s < 5 ? 14 : s
  return hslToHex((h + 15 * (ring - 1)) % 360, saturation, lightness)
}

/** The style palette spread over the slots G2's categorical scale reads —
 *  the palette's own colors first, then DERIVED ones (deriveColor) instead
 *  of the first colors again: with N colors, series 1 and N+1 used to share
 *  one color and read as one category in the legend. Known limitation: a
 *  CSS-named color cannot be re-shaded and cycles as before. */
export function expandPalette(
  palette?: string[],
  slots: number = PALETTE_SLOTS
): string[] | undefined {
  if (!palette || palette.length === 0) return undefined
  return Array.from({ length: Math.max(slots, palette.length) }, (_, i) =>
    deriveColor(palette[i % palette.length], Math.floor(i / palette.length))
  )
}

/** CSS for the HTML chart title (visible / font size / color). */
export function styleTitleCss(style: ChartStyle | null | undefined): Record<string, string> {
  const title = style?.title
  if (!title) return {}
  return {
    ...(title.visible === false ? { display: 'none' } : {}),
    ...(title.fontSize !== undefined ? { fontSize: title.fontSize + 'px' } : {}),
    ...(title.color ? { color: title.color } : {}),
  }
}

// --- the styleable view of a chart (what the panel works on) ---------------

/** A chart reduced to what styling needs: type, title, style and the bound
 *  field names (xAxis / yAxis / series for charts, columns for a table). */
export interface StyleableChart {
  type: ChartStyleType
  title: string
  style: ChartStyle
  columns: string[]
  xAxis: string[]
  yAxis: string[]
  series: string[]
}

const fieldName = (v: unknown): string | undefined =>
  v != null && typeof v === 'object' && typeof (v as { value?: unknown }).value === 'string'
    ? (v as { value: string }).value
    : undefined
const asList = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v != null ? [v] : [])
    .map(fieldName)
    .filter((s): s is string => s !== undefined)

/**
 * Read a chat chart object (`{type, title, axis: {x, y, series}, columns}`)
 * or a dashboard view chart (`{type, sourceType, title, xAxis, yAxis, series,
 * columns}`) into the panel's shape. `currentType` is the type actually
 * displayed (the toolbar may have switched it since the chart was stored).
 */
export function toStyleableChart(source: unknown, currentType?: ChartStyleType): StyleableChart {
  const chart = (source ?? {}) as Record<string, unknown>
  const type: ChartStyleType =
    currentType ??
    (isChartStyleType(chart.type)
      ? chart.type
      : isChartStyleType(chart.sourceType)
        ? chart.sourceType
        : 'table')
  return {
    type,
    title: typeof chart.title === 'string' ? chart.title : '',
    style: resolveChartStyle(chart.style, type),
    columns: asList(chart.columns),
    xAxis: asList(chart.xAxis ?? (chart.axis as Raw | undefined)?.x),
    yAxis: asList(chart.yAxis ?? (chart.axis as Raw | undefined)?.y),
    series: asList(chart.series ?? (chart.axis as Raw | undefined)?.series),
  }
}

/** The chart in the shape POST /chart/style/restyle expects. */
export function toRestyleChart(chart: StyleableChart): Record<string, unknown> {
  const obj = (name: string) => ({ name, value: name })
  return {
    type: chart.type,
    title: chart.title,
    ...(emptyStyle(chart.style) ? {} : { style: chart.style }),
    columns: chart.columns.map(obj),
    axis: {
      ...(chart.xAxis.length > 0 ? { x: obj(chart.xAxis[0]) } : {}),
      y: chart.yAxis.map(obj),
      ...(chart.series.length > 0 ? { series: obj(chart.series[0]) } : {}),
    },
  }
}

/** The chart object after a restyle: bindings kept, type / title / style
 *  replaced. */
export function withStyleOutcome(
  source: Record<string, unknown>,
  outcome: { type: ChartStyleType; title: string; style: ChartStyle }
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...source }
  next.type = outcome.type
  next.title = outcome.title
  if (emptyStyle(outcome.style)) delete next.style
  else next.style = outcome.style
  return next
}
