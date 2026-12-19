// style-theme — the single source of truth for what a "style theme" is.
//
// A theme is a role-based design-token object — the vocabulary every design
// system in the reference Agent Skills boils down to (lieflat's MONO /
// PRESETS: BG / TXT / MUT / FAINT / GRID / DATA / HERO / CAT / SER; the MBB
// palettes of VisActor's chart-assistant):
//
//   { colors: { background, surface?, text, muted?, faint?, grid?, data[],
//               hero?, positive?, negative? },
//     typography?: { fontFamily?, titleSize?, labelSize?, valueWeight? },
//     shape?: { cardRadius?, barRadius?, lineWidth?, markerSize?, donutHole? },
//     chart?: { background?, gridVisible?, labels?, legendPosition?, stacked?,
//               smooth? },
//     dashboard?: { background? } }
//
// Every token is whitelisted in THEME_PROPS (path, type, range) — the SAME
// list drives the style_theme prompt, the normalizer that sanitizes whatever
// the model (or a client) returns, and the token editors of the frontend
// StylePanel. ONE theme resolves to a ChartStyle per chart type
// (themeToChartStyle), so the existing G2 render path draws it unchanged and
// a single pick restyles a chat record or a whole dashboard.
//
// Contrast (text >= 4.5:1, data >= 3:1 against the background — the gate the
// lieflat guide states) is checked by themeContrastWarnings; it is ADVISORY:
// the theme is kept as generated and the codes travel with the outcome so the
// client can show a notice.
//
// Known limitations: contrast is computed for hex colors only (a named color
// yields no check); the dashboard tokens are applied by the frontend editor
// (canvas background), the backend stores them; fontFamily is validated by
// shape, not resolved — a font the browser lacks falls back silently.

import { extractNestedJson } from '../llm/extract-json';
import {
  coerceColor,
  normalizeChartStyle,
  PALETTE_MAX,
  type ChartStyle,
  type ChartStyleType,
} from './chart-style';

export { PALETTE_MAX };

export interface StyleThemeColors {
  /** Page / canvas background. */
  background: string;
  /** Card / plot surface; defaults to the background. */
  surface?: string;
  /** Primary text: titles, data labels. */
  text: string;
  /** Secondary text: axis labels, subtitles. */
  muted?: string;
  /** Hairlines, axis lines, source rows. */
  faint?: string;
  /** Grid lines; defaults to faint. */
  grid?: string;
  /** Series colors by importance; the first colors a single-series chart. */
  data: string[];
  /** The ONE emphasis color. */
  hero?: string;
  positive?: string;
  negative?: string;
}

export interface StyleThemeTypography {
  /** CSS font-family list, e.g. "Inter, system-ui, sans-serif". */
  fontFamily?: string;
  /** Chart / card title size (px). */
  titleSize?: number;
  /** Axis tick + data label size (px). */
  labelSize?: number;
  /** Weight of in-chart values (400–800). */
  valueWeight?: number;
}

export interface StyleThemeShape {
  /** Dashboard card corner radius (px). */
  cardRadius?: number;
  /** Bar / column corner radius (px). */
  barRadius?: number;
  lineWidth?: number;
  /** Line marker size (px); 0 hides the markers. */
  markerSize?: number;
  /** Donut hole of a pie (0–0.9). */
  donutHole?: number;
}

export interface StyleThemeChart {
  /** Plot background; defaults to surface, else the page background. */
  background?: string;
  gridVisible?: boolean;
  /** Data labels on the marks. */
  labels?: boolean;
  legendPosition?: 'top' | 'bottom' | 'left' | 'right';
  stacked?: boolean;
  smooth?: boolean;
}

export interface StyleThemeDashboard {
  /** Canvas background; defaults to the page background. */
  background?: string;
}

export interface StyleTheme {
  colors: StyleThemeColors;
  typography?: StyleThemeTypography;
  shape?: StyleThemeShape;
  chart?: StyleThemeChart;
  dashboard?: StyleThemeDashboard;
}

export type ThemePropType =
  | 'color'
  | 'background'
  | 'palette'
  | 'number'
  | 'boolean'
  | 'position'
  | 'font';

export interface ThemeProp {
  /** Dotted path into the theme ('colors.background'). */
  path: string;
  type: ThemePropType;
  /** Prompt-facing English label. */
  label: string;
  required?: boolean;
  min?: number;
  max?: number;
  unit?: string;
  options?: readonly string[];
}

export const THEME_PROP_TYPES: readonly ThemePropType[] = [
  'color',
  'background',
  'palette',
  'number',
  'boolean',
  'position',
  'font',
];

export const THEME_PROPS: readonly ThemeProp[] = [
  {
    path: 'colors.background',
    type: 'color',
    label: 'page and card background',
    required: true,
  },
  {
    path: 'colors.surface',
    type: 'color',
    label: 'card / plot surface (defaults to the background)',
  },
  {
    path: 'colors.text',
    type: 'color',
    label: 'primary text: titles and data labels',
    required: true,
  },
  {
    path: 'colors.muted',
    type: 'color',
    label: 'secondary text: axis labels and subtitles',
  },
  {
    path: 'colors.faint',
    type: 'color',
    label: 'hairlines, axis lines, source rows',
  },
  {
    path: 'colors.grid',
    type: 'color',
    label: 'grid lines (defaults to faint)',
  },
  {
    path: 'colors.data',
    type: 'palette',
    label:
      'series colors ordered by importance; the first colors a single-series chart',
    required: true,
  },
  { path: 'colors.hero', type: 'color', label: 'the ONE emphasis color' },
  { path: 'colors.positive', type: 'color', label: 'semantic positive color' },
  { path: 'colors.negative', type: 'color', label: 'semantic negative color' },
  {
    path: 'typography.fontFamily',
    type: 'font',
    label: 'CSS font-family list',
  },
  {
    path: 'typography.titleSize',
    type: 'number',
    label: 'title font size',
    min: 12,
    max: 32,
    unit: 'px',
  },
  {
    path: 'typography.labelSize',
    type: 'number',
    label: 'axis tick and data label font size',
    min: 8,
    max: 20,
    unit: 'px',
  },
  {
    path: 'typography.valueWeight',
    type: 'number',
    label: 'weight of in-chart values',
    min: 400,
    max: 800,
  },
  {
    path: 'shape.cardRadius',
    type: 'number',
    label: 'dashboard card corner radius',
    min: 0,
    max: 32,
    unit: 'px',
  },
  {
    path: 'shape.barRadius',
    type: 'number',
    label: 'bar corner radius',
    min: 0,
    max: 20,
    unit: 'px',
  },
  {
    path: 'shape.lineWidth',
    type: 'number',
    label: 'line stroke width',
    min: 1,
    max: 10,
    unit: 'px',
  },
  {
    path: 'shape.markerSize',
    type: 'number',
    label: 'line marker size (0 hides the markers)',
    min: 0,
    max: 8,
    unit: 'px',
  },
  {
    path: 'shape.donutHole',
    type: 'number',
    label: 'donut hole of a pie',
    min: 0,
    max: 0.9,
  },
  {
    path: 'chart.background',
    type: 'background',
    label: 'plot background color, or transparent',
  },
  { path: 'chart.gridVisible', type: 'boolean', label: 'draw grid lines' },
  {
    path: 'chart.labels',
    type: 'boolean',
    label: 'show data labels on the marks',
  },
  {
    path: 'chart.legendPosition',
    type: 'position',
    label: 'legend position',
    options: ['top', 'bottom', 'left', 'right'],
  },
  {
    path: 'chart.stacked',
    type: 'boolean',
    label: 'stack grouped bars instead of placing them side by side',
  },
  { path: 'chart.smooth', type: 'boolean', label: 'draw a smooth curved line' },
  {
    path: 'dashboard.background',
    type: 'background',
    label:
      'dashboard canvas background, or transparent (defaults to the page background)',
  },
];

/** The chart types a theme resolves to. */
export const THEME_CHART_TYPES: readonly ChartStyleType[] = [
  'table',
  'bar',
  'column',
  'line',
  'pie',
];

/** Contrast warning codes (the client localizes them). */
export type ThemeWarning =
  | 'text_low_contrast'
  | 'muted_low_contrast'
  | 'data_low_contrast';

// --- value coercion -------------------------------------------------------

const FONT_FAMILY = /^[A-Za-z0-9][A-Za-z0-9 ,'"_-]{0,79}$/;

/** A CSS font-family LIST: family names, spaces, commas and quotes only — no
 *  url(), no braces, no semicolon (the value is interpolated into CSS). */
export function coerceFontFamily(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return FONT_FAMILY.test(s) ? s : undefined;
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

function coerceData(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v) {
    const color = coerceColor(item);
    if (color && !out.includes(color)) out.push(color);
    if (out.length >= PALETTE_MAX) break;
  }
  return out.length > 0 ? out : undefined;
}

function coerceThemeProp(prop: ThemeProp, raw: unknown): unknown {
  switch (prop.type) {
    case 'color':
      return coerceColor(raw);
    case 'background':
      return raw === 'transparent' ? 'transparent' : coerceColor(raw);
    case 'palette':
      return coerceData(raw);
    case 'number':
      return coerceNumber(raw, prop.min ?? -Infinity, prop.max ?? Infinity);
    case 'boolean':
      return typeof raw === 'boolean' ? raw : undefined;
    case 'position':
      return typeof raw === 'string' && (prop.options ?? []).includes(raw)
        ? raw
        : undefined;
    case 'font':
      return coerceFontFamily(raw);
  }
}

// --- dotted-path access (two levels) --------------------------------------

type Raw = Record<string, unknown>;

function readPath(src: Raw, path: string): unknown {
  const [head, key] = path.split('.');
  const group = src[head];
  if (key === undefined) return group;
  return group != null && typeof group === 'object' && !Array.isArray(group)
    ? (group as Raw)[key]
    : undefined;
}

function hasPath(src: Raw, path: string): boolean {
  const [head, key] = path.split('.');
  if (!Object.prototype.hasOwnProperty.call(src, head)) return false;
  if (key === undefined) return true;
  const next = src[head];
  return (
    next != null &&
    typeof next === 'object' &&
    !Array.isArray(next) &&
    Object.prototype.hasOwnProperty.call(next, key)
  );
}

function writePath(target: Raw, path: string, value: unknown): void {
  const [head, key] = path.split('.');
  if (key === undefined) {
    target[head] = value;
    return;
  }
  const group = (target[head] ?? {}) as Raw;
  group[key] = value;
  target[head] = group;
}

function deletePath(target: Raw, path: string): void {
  const [head, key] = path.split('.');
  const group = target[head];
  if (key === undefined || group == null || typeof group !== 'object') return;
  delete (group as Raw)[key];
  if (Object.keys(group).length === 0) delete target[head];
}

// --- public API -----------------------------------------------------------

export interface NormalizedTheme {
  theme: StyleTheme;
  warnings: ThemeWarning[];
}

/** Keep only the whitelisted, well-typed tokens. Null when a REQUIRED token
 *  (colors.background / colors.text / colors.data) is missing or unusable —
 *  the boundary for everything a model or a client sends. */
export function normalizeStyleTheme(input: unknown): NormalizedTheme | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out: Raw = {};
  for (const prop of THEME_PROPS) {
    if (!hasPath(input as Raw, prop.path)) continue;
    const value = coerceThemeProp(prop, readPath(input as Raw, prop.path));
    if (value !== undefined) writePath(out, prop.path, value);
  }
  const theme = out as unknown as StyleTheme;
  if (!theme.colors?.background || !theme.colors?.text || !theme.colors?.data) {
    return null;
  }
  return { theme, warnings: themeContrastWarnings(theme) };
}

/** Apply a partial theme to `base`: a null value drops a token, an invalid
 *  value is ignored (the current one is kept), unknown keys are dropped.
 *  Null when the required tokens do not survive. */
export function mergeStyleTheme(
  base: StyleTheme | undefined,
  patch: unknown,
): NormalizedTheme | null {
  const out: Raw = base ? (JSON.parse(JSON.stringify(base)) as Raw) : {};
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    const src = patch as Raw;
    for (const prop of THEME_PROPS) {
      if (!hasPath(src, prop.path)) continue;
      const raw = readPath(src, prop.path);
      if (raw === null || raw === undefined) {
        deletePath(out, prop.path);
        continue;
      }
      const value = coerceThemeProp(prop, raw);
      if (value !== undefined) writePath(out, prop.path, value);
    }
  }
  return normalizeStyleTheme(out);
}

export function isSameTheme(a: StyleTheme, b: StyleTheme): boolean {
  return (
    JSON.stringify(normalizeStyleTheme(a)?.theme) ===
    JSON.stringify(normalizeStyleTheme(b)?.theme)
  );
}

// --- contrast -------------------------------------------------------------

/** WCAG relative luminance of a hex color (#RGB / #RRGGBB / #RRGGBBAA —
 *  the alpha channel is ignored, the RGB channels decide); null for
 *  anything else. */
export function relativeLuminance(color: string): number | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color.trim());
  if (!m) return null;
  const hex = m[1];
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map((c) => c + c)
          .join('')
      : hex.slice(0, 6);
  const chan = (i: number): number => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4);
}

/** WCAG contrast ratio (>= 1) between two hex colors; null when either
 *  cannot be read. */
export function contrastRatio(a: string, b: string): number | null {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** The minimum contrast the PRIMARY data color (data[0]) needs against the
 *  background. Later series may be lighter tints — a legitimate ordinal /
 *  secondary-series pattern in the reference guides — and are not checked. */
export const DATA_MIN_CONTRAST = 3;
/** The minimum contrast text needs against the background. */
export const TEXT_MIN_CONTRAST = 4.5;

/** Advisory contrast check of a normalized theme against its background
 *  (transparent backgrounds are skipped — the canvas behind is unknown). */
export function themeContrastWarnings(theme: StyleTheme): ThemeWarning[] {
  const warnings: ThemeWarning[] = [];
  const bg = theme.colors.background;
  if (bg === 'transparent') return warnings;
  const fails = (color: string | undefined, min: number): boolean => {
    if (!color) return false;
    const ratio = contrastRatio(color, bg);
    return ratio !== null && ratio < min;
  };
  if (fails(theme.colors.text, TEXT_MIN_CONTRAST))
    warnings.push('text_low_contrast');
  if (fails(theme.colors.muted, TEXT_MIN_CONTRAST))
    warnings.push('muted_low_contrast');
  if (fails(theme.colors.data[0], DATA_MIN_CONTRAST)) {
    warnings.push('data_low_contrast');
  }
  return warnings;
}

// --- theme → ChartStyle ---------------------------------------------------

/** The ChartStyle a theme yields for ONE chart type: colors by role, the
 *  typography and shape tokens mapped onto the chart-style whitelist, the
 *  chart switches passed through. Inapplicable keys are dropped by
 *  normalizeChartStyle, so the result is always a valid style for `type`. */
export function themeToChartStyle(
  theme: StyleTheme,
  type: ChartStyleType,
): ChartStyle {
  const c = theme.colors;
  const t = theme.typography;
  const s = theme.shape;
  const ch = theme.chart;
  const loose: Record<string, unknown> = {
    palette: c.data,
    background: ch?.background ?? c.surface ?? c.background,
    label: {
      enabled: ch?.labels,
      fontSize: t?.labelSize,
      color: c.text,
    },
    axis: {
      labelColor: c.muted ?? c.text,
      labelFontSize: t?.labelSize,
      lineColor: c.faint ?? c.grid,
      gridColor: c.grid ?? c.faint,
      gridVisible: ch?.gridVisible,
    },
    legend: { position: ch?.legendPosition },
    title: { color: c.text, fontSize: t?.titleSize },
    radius: s?.barRadius,
    lineWidth: s?.lineWidth,
    pointSize: s?.markerSize,
    smooth: ch?.smooth,
    innerRadius: s?.donutHole,
    stacked: ch?.stacked,
  };
  return normalizeChartStyle(loose, type);
}

/** The theme resolved for every chart type (what the client applies). */
export function resolveStyleTheme(
  theme: StyleTheme,
): Record<ChartStyleType, ChartStyle> {
  const out = {} as Record<ChartStyleType, ChartStyle>;
  for (const type of THEME_CHART_TYPES)
    out[type] = themeToChartStyle(theme, type);
  return out;
}

// --- prompt rendering -----------------------------------------------------

/** The editable tokens for the style_theme prompt: one line per token with
 *  its value shape and whether it is required. */
export function renderThemeSchemaPrompt(): string {
  return THEME_PROPS.map((p) => {
    const shape =
      p.type === 'number'
        ? `number ${p.min}-${p.max}${p.unit ? ' ' + p.unit : ''}`
        : p.type === 'palette'
          ? 'array of 1-12 colors'
          : p.type === 'position'
            ? `one of ${(p.options ?? []).join('|')}`
            : p.type === 'background'
              ? 'color or transparent'
              : p.type === 'font'
                ? 'CSS font-family list'
                : p.type;
    return `- ${p.path} (${shape})${p.required ? ' REQUIRED' : ''}: ${p.label}`;
  }).join('\n');
}

export interface ParsedStyleTheme extends NormalizedTheme {
  name: string;
  /** The raw theme object as answered — mergeStyleTheme needs it to honor
   *  a null ("drop this token") that normalization cannot represent. */
  raw: unknown;
}

export interface StyleThemeAnswer {
  name: string;
  /** The theme object as answered — possibly partial (a refinement). */
  raw: unknown;
}

/** The theme object + name inside a style_theme answer, WITHOUT judging the
 *  theme: `{name, theme}`, or a bare theme object. Null when the text holds no
 *  JSON object at all. A refinement round answers with a partial theme, so
 *  the caller decides whether the raw object is usable (on its own, or
 *  merged onto a base). */
export function extractStyleThemeAnswer(text: string): StyleThemeAnswer | null {
  const j = extractNestedJson(text);
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const o = j as Raw;
  const candidate =
    o.theme && typeof o.theme === 'object' && !Array.isArray(o.theme)
      ? o.theme
      : o;
  const name = typeof o.name === 'string' ? o.name.trim().slice(0, 64) : '';
  return { name, raw: candidate };
}

/** Parse the style_theme answer as a COMPLETE theme: `{name, theme}`, or a
 *  bare theme object. `name` is cut to 64 characters. Null when no usable
 *  theme is inside. */
export function parseStyleThemeResult(text: string): ParsedStyleTheme | null {
  const answer = extractStyleThemeAnswer(text);
  if (!answer) return null;
  const normalized = normalizeStyleTheme(answer.raw);
  if (!normalized) return null;
  return { ...normalized, name: answer.name, raw: answer.raw };
}
