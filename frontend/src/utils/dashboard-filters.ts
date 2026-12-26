// dashboard-filters — the frontend mirror of backend dashboard-params.ts:
// the filter definitions a dashboard stores (CoreDashboard.filters) and the
// value shapes its controls produce. The SERVER owns substitution, escaping and
// relative-date presets; the page only collects values and shows what the
// server resolved (resolved_params). DATE_PRESETS here is a list of keys for
// the management dialog — keep it in step with the backend's resolver.
//
// Lives in utils/ on purpose: api/ and stores/ may not import from views/
// (eslint no-restricted-imports), and both carry these types.
import { guid } from '@/utils/canvas'
import { useEmitt } from '@/utils/useEmitt'

export type DashboardFilterType = 'enum' | 'date_range' | 'number_range' | 'text'

export const FILTER_TYPES: DashboardFilterType[] = ['enum', 'date_range', 'number_range', 'text']

export interface DashboardEnumOption {
  label: string
  value: string
}

/** One filter of a dashboard (stored as JSON on the dashboard). */
export interface DashboardFilter {
  /** Frontend guid; lets the management dialog track rows across edits. */
  id?: string
  /** The SQL parameter name — `{{name}}` in a view's SQL. */
  name: string
  label: string
  type: DashboardFilterType
  required?: boolean
  /** enum: value | value[] (multiple) · date_range: [start, end] | preset ·
   *  number_range: [min, max] · text: string */
  default?: unknown
  /** enum only: multi-select renders `{{name}}` as 'a','b','c'. */
  multiple?: boolean
  /** enum: static options. */
  options?: DashboardEnumOption[]
  /** enum: dynamic options — the server runs it (first column = value). */
  optionSql?: { datasource: number; sql: string }
  /** enum: the embed content strips `optionSql` (the anonymous page must not
   *  see stored SQL) and sets this instead, so the bar still knows to fetch
   *  the options through the link's filter_options route. */
  dynamic?: boolean
}

/** An enum whose options come from the server, not from `options`. */
export const isDynamicEnum = (f: DashboardFilter): boolean =>
  f.type === 'enum' && !(f.options && f.options.length) && (!!f.optionSql || f.dynamic === true)

/** Values keyed by filter name — what query_views / test_sql receive. */
export type ParamValues = Record<string, unknown>

export const FILTER_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Relative date defaults — keys the backend resolves (labels: i18n
 *  dashboard.date_preset.*). A fixed `[start, end]` is the alternative. */
export const DATE_PRESETS = [
  'today',
  'yesterday',
  'last_7_days',
  'last_30_days',
  'this_week',
  'this_month',
  'this_year',
] as const

export type DatePreset = (typeof DATE_PRESETS)[number]

export const isDatePreset = (v: unknown): v is DatePreset =>
  typeof v === 'string' && (DATE_PRESETS as readonly string[]).includes(v)

export const isRangeFilter = (f: DashboardFilter): boolean =>
  f.type === 'date_range' || f.type === 'number_range'

/** The parameter names an SQL references (`{{name}}`, `{{name.start}}`…). */
export function paramRefs(sql: string): string[] {
  const out: string[] = []
  for (const m of (sql ?? '').matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z]+)?)\s*\}\}/g)) {
    if (!out.includes(m[1])) out.push(m[1])
  }
  return out
}

/** A fresh filter definition (the management dialog's "add" row). */
export function newFilter(type: DashboardFilterType = 'enum'): DashboardFilter {
  const f: DashboardFilter = { id: guid('filter'), name: '', label: '', type }
  if (type === 'enum') f.options = []
  return f
}

/** Parse what load_resource returned; malformed stored data → no filters. */
export function parseFilters(raw: unknown): DashboardFilter[] {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (f): f is DashboardFilter =>
      !!f && typeof f === 'object' && typeof (f as DashboardFilter).name === 'string'
  )
}

/** The i18n key of a filter type's label — the nested `filter_types`
 *  object (vue-i18n walks path segments, so a flat `"filter_type.enum"` key
 *  next to the `"filter_type"` label was unreachable). */
export const filterTypeKey = (type: DashboardFilterType): string => 'dashboard.filter_types.' + type

/** The label of a stored filter's type for the management dialog's type
 *  column: `enum` is split into single / multi-select (a multi-select enum read
 *  "single"), and a type the dictionary does not know — missing on a damaged
 *  stored row — is shown as text instead of as the key
 *  `dashboard.filter_types.undefined`, which vue-i18n warned about on every
 *  render (BUG-FILTER-I18N). */
export function filterTypeLabel(
  t: (key: string) => string,
  f: Pick<DashboardFilter, 'type' | 'multiple'>
): string {
  if (f.type === 'enum') {
    return t(
      f.multiple ? 'dashboard.filter_types.enum_multi' : 'dashboard.filter_types.enum_single'
    )
  }
  return (FILTER_TYPES as readonly string[]).includes(f.type)
    ? t(filterTypeKey(f.type))
    : String(f.type ?? '')
}

/** One refreshed view as query_views (authenticated) or the embed query returns it. */
export interface ViewResultLike {
  status: 'success' | 'failed'
  message: string
  data: { data: Record<string, unknown>[] }
}

/** Fold a query answer into a canvas_view_info map and re-render the views
 *  that changed (ChartComponent listens on `view-render-<id>`; it does not
 *  watch `data` itself, so a merge alone would not repaint). */
export function mergeViewResults(
  viewInfo: Record<string, unknown>,
  views: Record<string, ViewResultLike>
): void {
  const { emitter } = useEmitt()
  for (const [id, view] of Object.entries(views ?? {})) {
    const info = viewInfo[id]
    if (!info || typeof info !== 'object') continue
    const target = info as Record<string, unknown>
    target.data = view.data
    target.status = view.status
    target.message = view.message
    emitter.emit(`view-render-${id}`)
  }
}
