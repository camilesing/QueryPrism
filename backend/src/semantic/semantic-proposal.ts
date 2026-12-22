// semantic-proposal — deterministic field profiling + role / enum / metric
// suggestions for the semantic layer.
//
// PURE: no I/O, no LLM and no business vocabulary — every suggestion is derived
// from the shape of ONE row sample (unique count, numeric / date / boolean
// ratios, null ratio) plus the declared column type. semantic-proposal.service.ts
// feeds the sample, probes enum domains and turns accepted suggestions into
// governed writes.
//
// Known limitations (kept next to the code that owns them):
// - A column that looks categorical in the sample may hold more values in the
//   table; `enum_complete` is only true when the service scanned the whole table.
// - Date detection is syntactic (ISO, yyyy/MM/dd, yyyyMMdd, HH:mm[:ss]); epoch
//   integers are never read as dates, so an epoch column stays a `metric`.
// - The aggregation is a coarse heuristic (SUM for non-negative additive-looking
//   numbers with repeats, AVG otherwise). Names and comments are ignored on
//   purpose, so a rate stored in a column called "count" still gets AVG.
// - Identifier-like values (>= 98% unique) are proposed as `other` with low
//   confidence; free text between 50% and 98% uniqueness gets no suggestion.
// - `empty` (semantic-layer plan M3): a column NULL in every sampled row is
//   counted over the WHOLE table by the service (one COUNT statement per
//   chunk); only a confirmed 0 is reported. The accept DTO deliberately
//   rejects the kind — the fix is unchecking the column in the datasource,
//   not writing a semantic row.

import {
  quoteIdent,
  type QuoteStyle,
} from '../datasource/table-relation-suggest';

export type SuggestionKind = 'role' | 'enum' | 'metric' | 'empty';
export type ProposalAggregation = 'SUM' | 'AVG' | 'MAX' | 'MIN';
/** Every aggregation an atomic MetricDef accepts (metric-policy AtomicDef). */
export type AtomicAggregation =
  | 'SUM'
  | 'COUNT'
  | 'COUNT_DISTINCT'
  | 'AVG'
  | 'MAX'
  | 'MIN';

export type ReasonKey =
  | 'time_values'
  | 'boolean_flags'
  | 'categorical_text'
  | 'numeric_additive'
  | 'numeric_average'
  | 'unique_identifier'
  | 'all_null_table';

export interface FieldProfile {
  field: string;
  fieldType: string | null;
  isPrimaryKey: boolean;
  sampledRows: number;
  nonNull: number;
  uniqueCount: number;
  /** unique values / non-null values (0 when nothing is non-null). */
  uniqueRatio: number;
  nullRatio: number;
  numericRatio: number;
  timeRatio: number;
  boolRatio: number;
  allIntegers: boolean;
  minValue: number | null;
  maxValue: number | null;
}

export interface FieldSuggestion {
  kind: SuggestionKind;
  field: string;
  /** Target role for kind === 'role'. */
  role?: string;
  /** 0..1 — how sure the heuristic is, shown to the admin. */
  confidence: number;
  reason_key: ReasonKey;
  reason_params: Record<string, string | number>;
  /** Filled by the service for kind === 'enum' (dropped when the DISTINCT scan
   *  finds more values than the enum cap). */
  enum_values?: string[];
  /** Present for kind === 'metric'. */
  metric?: { name: string; aggregation: ProposalAggregation };
}

export interface ProfileMeta {
  fieldTypes?: Record<string, string>;
  primaryKeys?: string[];
}

export interface SuggestOptions {
  /** Same cap as `semantic.enum_max_values`. */
  enumMaxValues: number;
}

const TIME_RATIO = 0.9;
const NUMERIC_RATIO = 0.95;
const BOOL_RATIO = 0.9;
const UNIQUE_ID_RATIO = 0.98;
const CATEGORICAL_UNIQUE_RATIO = 0.5;
const MIN_NON_NULL = 5;
const ID_LIKE_MIN_ROWS = 20;

const EMPTY_TEXT = new Set(['', '-', '--', 'null', 'NULL', 'N/A', 'n/a', 'NA']);
const NUMERIC_TEXT = /^-?\d+(\.\d+)?$/;
const BOOL_TEXT = new Set(['true', 'false', 'yes', 'no']);
const DATE_PATTERNS = [
  /^\d{4}-\d{1,2}-\d{1,2}([ T]\d{1,2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/,
  /^\d{4}\/\d{1,2}\/\d{1,2}([ T]\d{1,2}:\d{2}(:\d{2})?)?$/,
  /^\d{1,2}:\d{2}(:\d{2})?$/,
];
const COMPACT_DATE = /^(\d{4})(\d{2})(\d{2})$/;
/** `empty` probing (plan M3): one COUNT statement per chunk of all-null
 *  columns; at most this many columns per table per run. */
export const EMPTY_COUNT_CHUNK = 50;
export const EMPTY_COUNT_MAX_COLUMNS = 20;

function isEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return EMPTY_TEXT.has(v.trim());
  return false;
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && NUMERIC_TEXT.test(v.trim())) {
    return Number(v.trim());
  }
  return null;
}

function toBool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const text = v.trim().toLowerCase();
    if (BOOL_TEXT.has(text)) return text === 'true' || text === 'yes';
  }
  return null;
}

function isDateLike(v: unknown): boolean {
  if (v instanceof Date) return !Number.isNaN(v.getTime());
  if (typeof v !== 'string') return false;
  const text = v.trim();
  if (DATE_PATTERNS.some((p) => p.test(text))) return true;
  const compact = COMPACT_DATE.exec(text);
  if (!compact) return false;
  const month = Number(compact[2]);
  const day = Number(compact[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Comparable text for distinct counting (never Object#toString). */
function distinctKey(v: unknown): string {
  if (typeof v === 'string') return v;
  if (
    typeof v === 'number' ||
    typeof v === 'boolean' ||
    typeof v === 'bigint'
  ) {
    return String(v);
  }
  if (v instanceof Date) return v.toISOString();
  return JSON.stringify(v) ?? '';
}

function pct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

/** Stable 32-bit FNV-1a of the raw name, base 36 — disambiguates column names
 *  whose ASCII slug is empty (non-Latin scripts) without carrying vocabulary. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (const ch of text) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/** Metric `code` (a lower-case identifier) derived from the column name — the
 *  only name a suggestion ever produces; it carries no business vocabulary.
 *  Non-ASCII names all collapsed to `value_<agg>`, so bulk-accepting metric
 *  suggestions overwrote earlier metrics; they now get a stable digest. */
export function metricCode(field: string, aggregation: string): string {
  const base = field
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return `${base || `col_${fnv1a(field)}`}_${aggregation.toLowerCase()}`;
}

function enumSuggestion(
  p: FieldProfile,
  reason_key: ReasonKey,
  reason_params: Record<string, string | number>,
): FieldSuggestion {
  return {
    kind: 'enum',
    field: p.field,
    confidence: p.uniqueCount <= 10 ? 0.8 : 0.6,
    reason_key,
    reason_params,
  };
}

/** Columns that are NULL in every sampled row (plan M3) — candidates for the
 *  whole-table COUNT the service runs. A sample shorter than MIN_NON_NULL
 *  rows proves nothing either way, so such columns are not candidates. Capped
 *  at EMPTY_COUNT_MAX_COLUMNS in column order. */
export function allNullFields(profiles: readonly FieldProfile[]): string[] {
  return profiles
    .filter((p) => p.nonNull === 0 && p.sampledRows >= MIN_NON_NULL)
    .slice(0, EMPTY_COUNT_MAX_COLUMNS)
    .map((p) => p.field);
}

/** Split `items` into consecutive chunks of at most `size` (never empty). */
export function chunkOf<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** `SELECT COUNT(c1) AS "c0", COUNT(c2) AS "c1" … FROM t` — one statement per
 *  chunk; the result row is read positionally, the aliases are for logs. Names
 *  come from synced metadata and are quoted the connection's way. */
export function buildEmptyCountSql(
  table: string,
  columns: readonly string[],
  style: QuoteStyle,
): string {
  if (columns.length === 0) return '';
  const counts = columns
    .map(
      (c, i) =>
        `COUNT(${quoteIdent(c, style)}) AS ${quoteIdent(`c${i}`, style)}`,
    )
    .join(', ');
  return `SELECT ${counts} FROM ${quoteIdent(table, style)}`;
}

/** The `empty` suggestion: the whole table holds no value for the column. */
export function emptySuggestion(field: string): FieldSuggestion {
  return {
    kind: 'empty',
    field,
    confidence: 1,
    reason_key: 'all_null_table',
    reason_params: {},
  };
}

/** Profile every column of one row sample (rows are arrays aligned with `columns`). */
export function profileColumns(
  columns: string[],
  rows: unknown[][],
  meta: ProfileMeta = {},
): FieldProfile[] {
  const primaryKeys = new Set(meta.primaryKeys ?? []);
  return columns.map((field, index) => {
    let nonNull = 0;
    let numeric = 0;
    let times = 0;
    let bools = 0;
    let allIntegers = true;
    let minValue: number | null = null;
    let maxValue: number | null = null;
    const distinct = new Set<string>();
    for (const row of rows) {
      const v = row[index];
      if (isEmptyValue(v)) continue;
      nonNull++;
      distinct.add(distinctKey(v));
      if (isDateLike(v)) {
        times++;
        continue;
      }
      if (toBool(v) !== null) {
        bools++;
        continue;
      }
      const n = toNumber(v);
      if (n !== null) {
        numeric++;
        if (!Number.isInteger(n)) allIntegers = false;
        if (minValue === null || n < minValue) minValue = n;
        if (maxValue === null || n > maxValue) maxValue = n;
      }
    }
    const ratio = (n: number) => (nonNull ? n / nonNull : 0);
    return {
      field,
      fieldType: meta.fieldTypes?.[field] ?? null,
      isPrimaryKey: primaryKeys.has(field),
      sampledRows: rows.length,
      nonNull,
      uniqueCount: distinct.size,
      uniqueRatio: ratio(distinct.size),
      nullRatio: rows.length ? 1 - nonNull / rows.length : 1,
      numericRatio: ratio(numeric),
      timeRatio: ratio(times),
      boolRatio: ratio(bools),
      allIntegers,
      minValue,
      maxValue,
    };
  });
}

/** Role / enum / metric suggestions for one profiled column (may be empty). */
export function suggestForField(
  p: FieldProfile,
  opts: SuggestOptions,
): FieldSuggestion[] {
  if (p.nonNull < MIN_NON_NULL) return [];
  const typeHint = (p.fieldType ?? '').toLowerCase();

  if (p.timeRatio >= TIME_RATIO) {
    const typed = /date|time|timestamp/.test(typeHint);
    return [
      {
        kind: 'role',
        field: p.field,
        role: 'time',
        confidence: typed ? 0.95 : round2(Math.min(0.9, p.timeRatio)),
        reason_key: 'time_values',
        reason_params: { ratio: pct(p.timeRatio) },
      },
    ];
  }

  if (p.boolRatio >= BOOL_RATIO) {
    const params = { ratio: pct(p.boolRatio) };
    return [
      {
        kind: 'role',
        field: p.field,
        role: 'dimension',
        confidence: 0.7,
        reason_key: 'boolean_flags',
        reason_params: params,
      },
      enumSuggestion(p, 'boolean_flags', params),
    ];
  }

  if (p.numericRatio >= NUMERIC_RATIO) {
    const idLike =
      p.isPrimaryKey ||
      (p.allIntegers &&
        p.uniqueRatio >= UNIQUE_ID_RATIO &&
        p.nonNull >= ID_LIKE_MIN_ROWS);
    if (idLike) {
      return [
        {
          kind: 'role',
          field: p.field,
          role: 'other',
          confidence: p.isPrimaryKey ? 0.8 : 0.6,
          reason_key: 'unique_identifier',
          reason_params: { ratio: pct(p.uniqueRatio) },
        },
      ];
    }
    const typed = /int|decimal|numeric|real|float|double|number|money/.test(
      typeHint,
    );
    const additive =
      p.minValue !== null &&
      p.minValue >= 0 &&
      p.maxValue !== null &&
      p.maxValue > 1 &&
      p.uniqueRatio < 0.9;
    const aggregation: ProposalAggregation = additive ? 'SUM' : 'AVG';
    const reason_key: ReasonKey = additive
      ? 'numeric_additive'
      : 'numeric_average';
    const confidence = round2(
      (typed ? 0.7 : 0.6) * Math.min(1, p.numericRatio + 0.05),
    );
    const reason_params = { ratio: pct(p.numericRatio), aggregation };
    return [
      {
        kind: 'role',
        field: p.field,
        role: 'metric',
        confidence,
        reason_key,
        reason_params,
      },
      {
        kind: 'metric',
        field: p.field,
        confidence,
        reason_key,
        reason_params,
        metric: { name: metricCode(p.field, aggregation), aggregation },
      },
    ];
  }

  if (
    p.uniqueCount <= opts.enumMaxValues &&
    p.uniqueRatio <= CATEGORICAL_UNIQUE_RATIO
  ) {
    const params = { count: p.uniqueCount, ratio: pct(p.uniqueRatio) };
    return [
      {
        kind: 'role',
        field: p.field,
        role: 'dimension',
        confidence: 0.8,
        reason_key: 'categorical_text',
        reason_params: params,
      },
      enumSuggestion(p, 'categorical_text', params),
    ];
  }

  if (
    p.numericRatio + p.timeRatio + p.boolRatio < 0.5 &&
    p.uniqueRatio >= UNIQUE_ID_RATIO
  ) {
    return [
      {
        kind: 'role',
        field: p.field,
        role: 'other',
        confidence: 0.5,
        reason_key: 'unique_identifier',
        reason_params: { ratio: pct(p.uniqueRatio) },
      },
    ];
  }
  return [];
}
