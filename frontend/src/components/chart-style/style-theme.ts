// style-theme — frontend half of the design-token theme layer.
//
// The contract is owned by the backend (backend/src/chart/style-theme.ts):
// the same token paths, value types and ranges are mirrored here BY HAND to
// drive the theme editors of the StylePanel. The server normalizes whatever
// the model or a client sends and resolves a theme into a ChartStyle per
// chart type (`resolved_styles`), so this file never maps tokens to a chart
// style — it only edits tokens and reads them back for the editors.
//
// Known limitation: the mirror is synchronized by hand — a token added on the
// server without an editor here is generated and applied but not editable.
import type { StyleTheme } from '@/api/style-theme'

export type ThemePropType = 'color' | 'background' | 'palette' | 'number' | 'boolean' | 'position'

interface Word {
  zh: string
  en: string
}

export interface ThemeProp {
  /** Dotted path into the theme ('colors.background'). */
  path: string
  type: ThemePropType
  label: Word
  min?: number
  max?: number
  step?: number
  unit?: string
  options?: Array<{ value: string; label: Word }>
}

const POSITIONS: Array<{ value: string; label: Word }> = [
  { value: 'top', label: { zh: '上', en: 'Top' } },
  { value: 'bottom', label: { zh: '下', en: 'Bottom' } },
  { value: 'left', label: { zh: '左', en: 'Left' } },
  { value: 'right', label: { zh: '右', en: 'Right' } },
]

/** The editable tokens, grouped in editor order: colors, typography, shape,
 *  chart switches. */
export const THEME_PROPS: ThemeProp[] = [
  { path: 'colors.background', type: 'color', label: { zh: '页面背景', en: 'Page background' } },
  {
    path: 'colors.surface',
    type: 'color',
    label: { zh: '卡片 / 图表底色', en: 'Card / plot surface' },
  },
  { path: 'colors.text', type: 'color', label: { zh: '文字', en: 'Text' } },
  {
    path: 'colors.muted',
    type: 'color',
    label: { zh: '次要文字 / 坐标轴', en: 'Muted text / axes' },
  },
  {
    path: 'colors.faint',
    type: 'color',
    label: { zh: '发丝线 / 轴线', en: 'Hairlines / axis lines' },
  },
  { path: 'colors.grid', type: 'color', label: { zh: '网格线', en: 'Grid lines' } },
  {
    path: 'colors.data',
    type: 'palette',
    label: { zh: '数据色（按重要性）', en: 'Series colors (by importance)' },
  },
  { path: 'colors.hero', type: 'color', label: { zh: '强调色', en: 'Emphasis color' } },
  {
    path: 'typography.titleSize',
    type: 'number',
    label: { zh: '标题字号', en: 'Title size' },
    min: 12,
    max: 32,
    step: 1,
    unit: 'px',
  },
  {
    path: 'typography.labelSize',
    type: 'number',
    label: { zh: '标签字号', en: 'Label size' },
    min: 8,
    max: 20,
    step: 1,
    unit: 'px',
  },
  {
    path: 'shape.cardRadius',
    type: 'number',
    label: { zh: '卡片圆角', en: 'Card radius' },
    min: 0,
    max: 32,
    step: 1,
    unit: 'px',
  },
  {
    path: 'shape.barRadius',
    type: 'number',
    label: { zh: '柱圆角', en: 'Bar radius' },
    min: 0,
    max: 20,
    step: 1,
    unit: 'px',
  },
  {
    path: 'shape.lineWidth',
    type: 'number',
    label: { zh: '线宽', en: 'Line width' },
    min: 1,
    max: 10,
    step: 1,
    unit: 'px',
  },
  {
    path: 'shape.markerSize',
    type: 'number',
    label: { zh: '标记大小', en: 'Marker size' },
    min: 0,
    max: 8,
    step: 0.5,
    unit: 'px',
  },
  {
    path: 'shape.donutHole',
    type: 'number',
    label: { zh: '环内径', en: 'Donut hole' },
    min: 0,
    max: 0.9,
    step: 0.05,
  },
  {
    path: 'chart.background',
    type: 'background',
    label: { zh: '图表底色', en: 'Plot background' },
  },
  { path: 'chart.gridVisible', type: 'boolean', label: { zh: '显示网格线', en: 'Grid lines' } },
  { path: 'chart.labels', type: 'boolean', label: { zh: '显示数据标签', en: 'Data labels' } },
  {
    path: 'chart.legendPosition',
    type: 'position',
    label: { zh: '图例位置', en: 'Legend position' },
    options: POSITIONS,
  },
  { path: 'chart.stacked', type: 'boolean', label: { zh: '堆叠', en: 'Stacked bars' } },
  { path: 'chart.smooth', type: 'boolean', label: { zh: '平滑曲线', en: 'Smooth line' } },
  {
    path: 'dashboard.background',
    type: 'background',
    label: { zh: '看板画布背景', en: 'Dashboard canvas' },
  },
]

// --- dotted-path access (two levels at most) ------------------------------

type Raw = Record<string, unknown>

export function getThemeValue(theme: StyleTheme | null | undefined, path: string): unknown {
  const [head, key] = path.split('.')
  const group = (theme as Raw | null | undefined)?.[head]
  return key === undefined ? group : (group as Raw | undefined)?.[key]
}

/** Immutable update: returns a NEW theme with `path` set to `value` (a null /
 *  undefined value deletes the key; an emptied group is removed). */
export function setThemeValue(theme: StyleTheme, path: string, value: unknown): StyleTheme {
  const [head, key] = path.split('.')
  const next: Raw = { ...theme }
  if (key === undefined) {
    if (value === null || value === undefined) delete next[head]
    else next[head] = value
    return next as unknown as StyleTheme
  }
  const group: Raw = { ...((next[head] as Raw | undefined) ?? {}) }
  if (value === null || value === undefined) delete group[key]
  else group[key] = value
  if (Object.keys(group).length === 0) delete next[head]
  else next[head] = group
  return next as unknown as StyleTheme
}

/** The colors a theme is previewed with: the data palette, else the text /
 *  background pair. */
export function themeSwatches(theme: StyleTheme): string[] {
  const colors = theme?.colors
  if (!colors) return []
  if (colors.data?.length) return colors.data.slice(0, 6)
  return [colors.background, colors.text].filter((c): c is string => !!c)
}

/** CSS custom properties a theme defines, for the dashboard canvas: the
 *  canvas background plus the role colors as variables the cards may use. */
export function themeCssVars(theme: StyleTheme): Record<string, string> {
  const c = theme.colors
  const vars: Record<string, string> = {
    '--qp-theme-bg': c.background,
    '--qp-theme-surface': c.surface ?? c.background,
    '--qp-theme-text': c.text,
    '--qp-theme-muted': c.muted ?? c.text,
    '--qp-theme-faint': c.faint ?? c.grid ?? c.muted ?? c.text,
    '--qp-theme-grid': c.grid ?? c.faint ?? c.muted ?? c.text,
    '--qp-theme-radius': (theme.shape?.cardRadius ?? 0) + 'px',
    ...(theme.typography?.fontFamily ? { '--qp-theme-font': theme.typography.fontFamily } : {}),
  }
  if (c.data[0]) vars['--qp-theme-data'] = c.data[0]
  if (c.hero) vars['--qp-theme-hero'] = c.hero
  return vars
}
