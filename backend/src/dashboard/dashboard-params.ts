// dashboard-params — dashboard-level filters and the `{{param}}` substitution
// into a view's stored SQL.
//
// A filter definition (DashboardFilter, stored in CoreDashboard.filters) names
// a parameter the author references in a view's SQL as `{{name}}`. Range types
// expose two names instead: date_range → `{{name.start}}` / `{{name.end}}`,
// number_range → `{{name.min}}` / `{{name.max}}`. A multi-select enum renders
// `{{name}}` as a quoted, comma-separated list for `IN (...)`.
//
// Substitution happens BEFORE SqlSafetyService sees the statement (the parser
// would reject `{{...}}`), so the final SQL is validated exactly like any other
// dashboard SQL: one read-only statement over checked tables. Values are never
// trusted: each one is checked against its filter (enum membership for static
// options, date / number shape) and escaped (single quotes doubled). String-like
// values (text, enum, date) are rendered QUOTED — the author writes `{{name}}`
// bare, never '\{{name}}\' — and number_range sides as validated bare numbers.
//
// Defaults: a concrete default (matching the filter's type) is applied when
// the caller sends no value; a date_range default may instead be one of
// DATE_PRESETS, resolved here so a load without params still works.
//
// Known limitations: a missing optional value renders NULL (so `= NULL` /
// `IN (NULL)` match nothing — an author who wants "no filter" marks the filter
// required and gives it a default); an empty multi-select renders NULL too;
// dynamic (optionSql) enums are not membership-checked here — escaping plus the
// read-only validator cover them; relative presets resolve in the server's
// timezone. The frontend's preset list (dashboard-filters.ts) must stay in step
// with DATE_PRESETS.
import { BadRequestException } from '@nestjs/common';
import { tr } from '../common/i18n/translate';

export type DashboardFilterType =
  | 'enum'
  | 'date_range'
  | 'number_range'
  | 'text';

export const DASHBOARD_FILTER_TYPES: readonly DashboardFilterType[] = [
  'enum',
  'date_range',
  'number_range',
  'text',
];

export interface DashboardEnumOption {
  label: string;
  value: string;
}

/** One filter of a dashboard (CoreDashboard.filters[i]). */
export interface DashboardFilter {
  /** Frontend guid (edits); optional on the wire. */
  id?: string;
  /** The SQL parameter name — `{{name}}`. Identifier, unique per dashboard. */
  name: string;
  /** Display label of the control. */
  label: string;
  type: DashboardFilterType;
  /** A required parameter with no value is a 400 (not NULL). */
  required?: boolean;
  /** enum: value | value[] (multiple) · date_range: [start, end] | preset ·
   *  number_range: [min, max] · text: string */
  default?: unknown;
  /** enum only: multi-select renders `{{name}}` as 'a','b','c'. */
  multiple?: boolean;
  /** enum: static option list. */
  options?: DashboardEnumOption[];
  /** enum: dynamic options — first column = value, second (if any) = label. */
  optionSql?: { datasource: number; sql: string };
}

/** Caller-supplied values keyed by filter name. */
export type ParamValues = Record<string, unknown>;

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `{{name}}` or `{{name.suffix}}`; whitespace inside the braces is allowed. */
const REF_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z]+))?\s*\}\}/g;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const DATE_PRESETS = [
  'today',
  'yesterday',
  'last_7_days',
  'last_30_days',
  'this_week',
  'this_month',
  'this_year',
] as const;

export type DatePreset = (typeof DATE_PRESETS)[number];

const isDatePreset = (v: unknown): v is DatePreset =>
  typeof v === 'string' && (DATE_PRESETS as readonly string[]).includes(v);

function fail(key: string, args: Record<string, unknown> = {}): never {
  throw new BadRequestException(tr('dashboard.' + key, args));
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function fmtDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function shiftDays(d: Date, days: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + days);
  return out;
}

/** `[start, end]` (inclusive, YYYY-MM-DD, local time) of a relative preset —
 *  "to date" ranges end today so no future rows are asked for. */
export function resolveDatePreset(
  preset: DatePreset,
  now: Date = new Date(),
): [string, string] {
  const today = fmtDate(now);
  switch (preset) {
    case 'today':
      return [today, today];
    case 'yesterday':
      return [fmtDate(shiftDays(now, -1)), fmtDate(shiftDays(now, -1))];
    case 'last_7_days':
      return [fmtDate(shiftDays(now, -6)), today];
    case 'last_30_days':
      return [fmtDate(shiftDays(now, -29)), today];
    case 'this_week': {
      // ISO week: Monday is day 1
      const monday = shiftDays(now, -((now.getDay() + 6) % 7));
      return [fmtDate(monday), today];
    }
    case 'this_month':
      return [`${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`, today];
    case 'this_year':
      return [`${now.getFullYear()}-01-01`, today];
  }
}

/** Every `{{name}}` / `{{name.suffix}}` reference of a statement, in order,
 *  deduplicated. */
export function extractParamRefs(sql: string): string[] {
  const out: string[] = [];
  for (const m of sql.matchAll(REF_RE)) {
    const ref = m[2] ? `${m[1]}.${m[2]}` : m[1];
    if (!out.includes(ref)) out.push(ref);
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v != null && typeof v === 'object' && !Array.isArray(v);

/** Strict validation of the filters a save sends. Returns the definitions
 *  trimmed to their known keys. Throws a translated 400 on anything a viewer
 *  could not use (bad / duplicate names, unknown type, optionless enum, a
 *  static enum's default outside its options…). */
export function normalizeFilters(raw: unknown): DashboardFilter[] {
  if (raw == null || raw === '') return [];
  if (!Array.isArray(raw)) fail('filters_invalid');
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    if (!isObj(entry)) fail('filter_invalid', { name: String(i) });
    const name = entry.name;
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
      fail('filter_name_invalid', { name: String(name) });
    }
    if (seen.has(name)) fail('filter_name_duplicate', { name });
    seen.add(name);
    const type = entry.type as DashboardFilterType;
    if (!DASHBOARD_FILTER_TYPES.includes(type)) {
      fail('filter_type_invalid', { type: String(type) });
    }
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    if (!label) fail('filter_label_required', { name });
    const out: DashboardFilter = {
      ...(typeof entry.id === 'string' && entry.id ? { id: entry.id } : {}),
      name,
      label,
      type,
      ...(entry.required === true ? { required: true } : {}),
    };
    if (
      entry.default !== undefined &&
      entry.default !== null &&
      entry.default !== ''
    ) {
      out.default = entry.default;
    }
    if (type === 'enum') {
      if (entry.multiple === true) out.multiple = true;
      const optionSql = entry.optionSql;
      const options = entry.options;
      if (isObj(optionSql)) {
        if (
          !Number.isInteger(optionSql.datasource) ||
          typeof optionSql.sql !== 'string' ||
          !optionSql.sql.trim()
        ) {
          fail('filter_option_sql_invalid', { name });
        }
        out.optionSql = {
          datasource: optionSql.datasource as number,
          sql: optionSql.sql,
        };
      } else if (Array.isArray(options) && options.length > 0) {
        out.options = options.map((o) => {
          if (!isObj(o) || typeof o.value !== 'string' || o.value === '') {
            fail('filter_options_invalid', { name });
          }
          return {
            label: typeof o.label === 'string' ? o.label : o.value,
            value: o.value,
          };
        });
        // A default outside the static list could never be picked: every load
        // would fail the views referencing the parameter with param_enum_invalid
        // (the management dialog checks this; the API did not). Mirrors
        // renderValue: a multiple default is checked per entry, a single one
        // as its first element.
        const allowed = new Set(out.options.map((o) => o.value));
        let defaults: unknown[] = [];
        if (out.default !== undefined) {
          defaults = Array.isArray(out.default) ? out.default : [out.default];
          if (!out.multiple) defaults = defaults.slice(0, 1);
        }
        for (const d of defaults) {
          if (!allowed.has(String(d))) {
            fail('param_enum_invalid', { name, value: String(d) });
          }
        }
      } else {
        fail('filter_options_required', { name });
      }
    }
    return out;
  });
}

/** Lenient read of stored filters: keeps only entries whose name and type are
 *  usable (rows written before a rule changed must not break every load). */
export function coerceFilters(raw: unknown): DashboardFilter[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is DashboardFilter => {
    if (!isObj(e)) return false;
    return (
      typeof e.name === 'string' &&
      NAME_RE.test(e.name) &&
      DASHBOARD_FILTER_TYPES.includes(e.type as DashboardFilterType)
    );
  });
}

/** Range shapes a client may send → `[a, b]`; null when neither. */
function toRange(v: unknown): [unknown, unknown] | null {
  if (Array.isArray(v) && v.length >= 2) return [v[0], v[1]];
  if (isObj(v) && ('start' in v || 'min' in v)) {
    return [v.start ?? v.min, v.end ?? v.max];
  }
  return null;
}

const isMissing = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  v === '' ||
  (Array.isArray(v) && v.length === 0);

function shapeValue(filter: DashboardFilter, v: unknown): unknown {
  if (isMissing(v)) return undefined;
  switch (filter.type) {
    case 'enum':
      if (filter.multiple) {
        const list = Array.isArray(v) ? v : [v];
        return list.map((x) => String(x));
      }
      return Array.isArray(v) ? String(v[0]) : String(v);
    case 'date_range':
    case 'number_range': {
      // A range SHAPE with a side missing (`[10]`, `{min: 1}`, `[10, null]`)
      // is malformed, not absent: DASHF-21 — it used to fall back to the
      // default (or NULL) for one type and 400 for the other. A scalar stays
      // "treated as missing".
      if (Array.isArray(v) || isObj(v)) {
        const r = toRange(v);
        if (!r || isMissing(r[0]) || isMissing(r[1])) {
          fail(
            filter.type === 'number_range'
              ? 'param_number_invalid'
              : 'param_date_invalid',
            { name: filter.name },
          );
        }
        return [r[0], r[1]];
      }
      return undefined;
    }
    default:
      return String(v);
  }
}

/** The effective value of every filter: the caller's value when it carries
 *  one, else the filter's default (a concrete one of the right shape, or a
 *  date preset). Filters with neither are absent from the result. `values`
 *  may be null / non-object (an unvalidated route body): read as empty. */
export function resolveParamValues(
  filters: DashboardFilter[],
  values: ParamValues | null = {},
  now: Date = new Date(),
): ParamValues {
  const out: ParamValues = {};
  for (const f of filters) {
    // a JSON `null` from a route body reads as "no values" (load_resource
    // sent `params: null` straight through — `null[name]` was a 500)
    const given = shapeValue(f, values?.[f.name]);
    if (given !== undefined) {
      out[f.name] = given;
      continue;
    }
    if (f.type === 'date_range' && isDatePreset(f.default)) {
      out[f.name] = resolveDatePreset(f.default, now);
      continue;
    }
    const d = shapeValue(f, f.default);
    if (d !== undefined) out[f.name] = d;
  }
  return out;
}

const escapeLiteral = (v: unknown): string => String(v).replace(/'/g, "''");

/** Which half of a range a reference names. */
type RangeSide = 'start' | 'end' | 'min' | 'max';

const RANGE_SIDES: Record<
  'date_range' | 'number_range',
  [RangeSide, RangeSide]
> = {
  date_range: ['start', 'end'],
  number_range: ['min', 'max'],
};

/** Render one value for SQL — quoted for string-like types, bare for numbers.
 *  A missing optional value is NULL; a missing required one, a value outside a
 *  static enum, or a malformed date / number is a translated 400. Range types
 *  validate BOTH sides and return the one `side` asks for. */
function renderValue(
  filter: DashboardFilter,
  value: unknown,
  side?: RangeSide,
): string {
  const missing = () => {
    if (filter.required) fail('param_required', { name: filter.name });
    return 'NULL';
  };
  if (isMissing(value)) return missing();
  switch (filter.type) {
    case 'text':
      return `'${escapeLiteral(value)}'`;
    case 'enum': {
      const list = filter.multiple
        ? Array.isArray(value)
          ? value
          : [value]
        : [value];
      if (list.length === 0) return missing();
      const allowed = filter.options?.length
        ? new Set(filter.options.map((o) => o.value))
        : null;
      const rendered = list.map((v) => {
        const s = String(v);
        if (allowed && !allowed.has(s)) {
          fail('param_enum_invalid', { name: filter.name, value: s });
        }
        return `'${escapeLiteral(s)}'`;
      });
      return filter.multiple ? rendered.join(', ') : rendered[0];
    }
    case 'date_range': {
      const r = toRange(value);
      if (!r || isMissing(r[0]) || isMissing(r[1])) return missing();
      const [s, e] = [String(r[0]), String(r[1])];
      if (!DATE_RE.test(s) || !DATE_RE.test(e)) {
        fail('param_date_invalid', { name: filter.name });
      }
      return `'${escapeLiteral(side === 'end' ? e : s)}'`;
    }
    case 'number_range': {
      const r = toRange(value);
      if (!r) fail('param_value_invalid', { name: filter.name });
      const nums = r.map((x) => {
        if (isMissing(x)) return null;
        const n = typeof x === 'number' ? x : Number(String(x).trim());
        return Number.isFinite(n) ? n : null;
      });
      if (nums.every((n) => n === null)) return missing();
      if (nums.some((n) => n === null)) {
        fail('param_number_invalid', { name: filter.name });
      }
      return String(side === 'max' ? nums[1] : nums[0]);
    }
  }
}

/** Replace every `{{param}}` of a statement with its rendered value. Values
 *  are resolved (caller's → default → preset) first; `{{name}}` of a range
 *  type or `{{x.start}}` of a scalar one is a 400, as is an unknown name. */
export function substituteParams(
  sql: string,
  filters: DashboardFilter[],
  values: ParamValues = {},
  now: Date = new Date(),
): string {
  if (!sql || !sql.includes('{{')) return sql;
  const resolved = resolveParamValues(filters, values, now);
  const byName = new Map(filters.map((f) => [f.name, f]));
  return sql.replace(REF_RE, (_m, name: string, suffix?: string) => {
    const filter = byName.get(name);
    if (!filter) fail('param_unknown', { name });
    const sides =
      filter.type === 'date_range' || filter.type === 'number_range'
        ? RANGE_SIDES[filter.type]
        : null;
    if (sides) {
      if (suffix !== sides[0] && suffix !== sides[1]) {
        fail('param_range_suffix', { name });
      }
    } else if (suffix) {
      fail('param_scalar_suffix', { name, suffix });
    }
    return renderValue(filter, resolved[name], suffix as RangeSide | undefined);
  });
}
