// table-relation-suggest — data-validated foreign-key inference behind the
// relation editor's "suggest relations" action. PURE: no I/O, no LLM. The
// service (table-relation-suggest.service.ts) samples the tables, runs the
// probes and localizes the reasons.
//
// Two phases, memory first (semantic-layer dev plan M1; thresholds and the
// ambiguity / dense-key guards follow NVIDIA auto-ontology semantic_fk.py +
// fk_values.py, re-implemented for TS + node-sql-parser — not copied):
//   1. planRelationProbes(tables, edges, samples): name affinity between the
//      candidate FK column and the candidate key TABLE, type family, sample
//      containment, ambiguity pre-filter. Returns the pairs worth a probe in
//      probe order, plus the ones the sample already settled.
//   2. judgeProbe(row): one COUNT/SUM probe row → containment. The service
//      keeps a pair only at >= MIN_CONTAINMENT.
//   buildRelationSuggestions(): groups confirmed pairs per FK column — the
//      highest-affinity one is `default`, the others ride in `competing`.
//
// Direction is fixed FK → PK: only non-primary-key columns are ever offered
// as the FK side, only primary keys (or, without one, a >= 98%-unique column)
// as the key side. A self-reference (parent_id → id) is allowed.
//
// Known limitations (next to the code that owns them):
// - No LLM: a DENSE integer key with no name affinity is dropped outright
//   (auto-ontology asks a model there); with affinity it is kept at
//   `medium`. Affinity is a token match of the column name against the key
//   TABLE's name: a crude plural stem (customer/customers, country/
//   countries) and a >= 3-char prefix rule so cust_id meets customers.
//   Abbreviations shorter than that, or a key named unlike its table, are
//   missed.
// - Samples are the connector's unordered first-N rows, not ascending
//   distinct values: sample containment only ever CONFIRMS (>= 0.9), or
//   drops when the key table's whole content fit in the sample. A truncated
//   key sample that looks poor still goes to the probe.
// - Probe containment is over the lowest 1000 distinct FK values, not the
//   table. There is no _beats_chance control (shifted integers / random
//   text of the same length); the dense-key guard covers the common
//   coincidence only.
// - One probe SQL per candidate pair; big schemas rely on the caller's budget
//   (relation.suggest_max_probes / 60 s) to truncate.
import {
  profileColumns,
  type FieldProfile,
} from '../semantic/semantic-proposal';
import type { TableRelationEdge } from './m-schema.builder';

/** Share of the FK's distinct values the key must hold (auto-ontology
 *  MIN_CONTAINMENT). Below 1 so a few orphaned rows do not hide the match. */
export const MIN_CONTAINMENT = 0.9;
/** Below this many non-null sample values on either side the sample cannot
 *  decide — the pair goes to the probe instead of being dropped. */
export const MIN_NON_NULL = 5;
/** Distinct FK values one probe counts at most. */
export const PROBE_DISTINCT_LIMIT = 1000;
/** A key whose integers span at most twice its distinct count is "dense":
 *  nearly any small integer FK would be contained in it by coincidence. */
const DENSE_UNIQUE_RATIO = 0.95;
/** Rendered values shorter than this occur in every small key. */
const MIN_VALUE_LENGTH = 3;
/** Column-name words whose values match other label columns, not keys. */
const LABEL_TOKENS = new Set([
  'name',
  'title',
  'label',
  'description',
  'desc',
  'comment',
  'note',
  'notes',
]);
/** Words every key name may carry; sharing one says nothing about the entity. */
const GENERIC_TOKENS = new Set(['id', 'pk', 'fk']);
const UNIQUE_KEY_RATIO = 0.98;

export type SuggestionConfidence = 'high' | 'medium';
export type SuggestionReason =
  | 'name_and_values'
  | 'values_only'
  | 'self_reference';

export interface SuggestField {
  fieldName: string;
  fieldType: string | null;
  isPrimaryKey: boolean;
  checked: boolean;
}

export interface SuggestTable {
  tableName: string;
  checked: boolean;
  fields: SuggestField[];
}

/** One table's sample: the connector's row-major rows plus the column order
 *  they are aligned with. `complete` is true when the whole table fit in the
 *  sample (rows < the sampling limit) — only then may a poor containment
 *  drop a pair. */
export interface TableSample {
  columns: string[];
  rows: unknown[][];
  complete: boolean;
}

export type RelationSamples = ReadonlyMap<string, TableSample>;

export interface RelationCandidate {
  // FK side
  fromTable: string;
  fromField: string;
  // PK side
  toTable: string;
  toField: string;
  /** |tokens(fromField) ∩ tokens(toTable)| after the generic-word strip. */
  affinity: number;
  /** Sample containment, or null when the sample could not decide. */
  containmentSample: number | null;
  selfReference: boolean;
  /** The key looked like a dense integer run on its sample. */
  denseKey: boolean;
  /** Settled on the sample alone (>= MIN_CONTAINMENT) — no probe needed. */
  confirmedBySample: boolean;
  reasonKey: SuggestionReason;
}

export interface ConfirmedCandidate extends RelationCandidate {
  containment: number;
  containmentSource: 'probe' | 'sample';
}

export interface RelationSuggestion {
  from_table: string;
  from_field: string;
  to_table: string;
  to_field: string;
  confidence: SuggestionConfidence;
  /** 0..1 — the probe value, or the sample value when the sample settled it. */
  containment: number;
  containment_source: 'probe' | 'sample';
  self_reference: boolean;
  /** True on the highest-affinity suggestion of one FK column. */
  default: boolean;
  reason_key: SuggestionReason;
  /** Localized by the service. */
  reason?: string;
  competing?: Array<{
    to_table: string;
    to_field: string;
    containment: number;
  }>;
}

export interface RelationSuggestResult {
  datasource_id: number;
  suggestions: RelationSuggestion[];
  probed: number;
  truncated: boolean;
}

export interface ProbeVerdict {
  total: number;
  matched: number;
  containment: number;
}

/** Identifier quoting per dialect: MySQL backticks, everything else
 *  (PostgreSQL, SQLite, Excel's DuckDB) ANSI double quotes, internal quote
 *  doubled. Names come from synced metadata, never from user input. */
export type QuoteStyle = 'mysql' | 'ansi';

export function quoteIdent(name: string, style: QuoteStyle): string {
  return style === 'mysql'
    ? `\`${name.replace(/`/g, '``')}\``
    : `"${name.replace(/"/g, '""')}"`;
}

export interface ProbePair {
  fromTable: string;
  fromField: string;
  toTable: string;
  toField: string;
}

/** The containment probe (one statement, three dialects):
 *  `SELECT COUNT(*) total, SUM(matched) FROM (DISTINCT FK values, capped)`. */
export function buildProbeSql(
  p: ProbePair,
  style: QuoteStyle,
  asText: boolean,
): string {
  const f = quoteIdent(p.fromField, style);
  const ft = quoteIdent(p.fromTable, style);
  const k = quoteIdent(p.toField, style);
  const kt = quoteIdent(p.toTable, style);
  const cast = (x: string) =>
    style === 'mysql' ? `CAST(${x} AS CHAR)` : `CAST(${x} AS TEXT)`;
  const on = asText ? `${cast(`k.${k}`)} = ${cast('f.v')}` : `k.${k} = f.v`;
  return (
    `SELECT COUNT(*) AS total, ` +
    `SUM(CASE WHEN EXISTS (SELECT 1 FROM ${kt} k WHERE ${on}) ` +
    `THEN 1 ELSE 0 END) AS matched ` +
    `FROM (SELECT DISTINCT ${f} AS v FROM ${ft} WHERE ${f} IS NOT NULL ` +
    `LIMIT ${PROBE_DISTINCT_LIMIT}) f`
  );
}

/** One probe row `[total, matched]` → containment, or null when the probe
 *  decided nothing (no row, unparsable numbers, or an empty FK side). */
export function judgeProbe(
  row: readonly unknown[] | undefined | null,
): ProbeVerdict | null {
  if (!row || row.length < 2) return null;
  const total = Number(row[0]);
  const matched = row[1] === null || row[1] === undefined ? 0 : Number(row[1]);
  if (!Number.isFinite(total) || !Number.isFinite(matched) || total <= 0) {
    return null;
  }
  return { total, matched, containment: matched / total };
}

/** Dense integer key on the sample: every value an integer, nearly unique,
 *  and the range no wider than twice the distinct count. */
export function isDenseKey(p: FieldProfile): boolean {
  if (p.nonNull < MIN_NON_NULL || !p.allIntegers || p.numericRatio < 1) {
    return false;
  }
  if (p.minValue === null || p.maxValue === null) return false;
  if (p.uniqueRatio < DENSE_UNIQUE_RATIO) return false;
  return p.maxValue - p.minValue + 1 <= 2 * p.uniqueCount;
}

/** Lower-cased words of a name: split on non-alphanumerics, digit
 *  boundaries and camelCase, generic key words dropped.
 *  `customer_id` → [customer], `address2line1` → [address, 2, line, 1]. */
export function relationNameTokens(name: string): string[] {
  const words = name
    .replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[a-z])(?=\d)|(?<=\d)(?=[a-z])/g, '_')
    .toLowerCase();
  return words
    .split(/[^a-z0-9]+/)
    .filter((t) => t !== '' && !GENERIC_TOKENS.has(t));
}

/** A column whose value-only match would be a coincidence: all its sample
 *  values render shorter than MIN_VALUE_LENGTH, or its name carries a label
 *  word. Such a column needs name affinity to be suggested at all. */
export function isValueSearchAmbiguous(
  columnName: string,
  values: readonly unknown[],
): boolean {
  if (values.length === 0) return true;
  const words = new Set(
    columnName
      .replace(/(?<=[a-z0-9])(?=[A-Z])/g, '_')
      .toLowerCase()
      .split(/[^a-z0-9]+/),
  );
  for (const w of words) if (LABEL_TOKENS.has(w)) return true;
  return values.every((v) => renderValue(v).length < MIN_VALUE_LENGTH);
}

type TypeFamily =
  | 'integer'
  | 'number'
  | 'text'
  | 'date'
  | 'boolean'
  | 'binary'
  | 'other';

/** Declared column type → family; 'other' when unknown or missing. */
export function typeFamilyOf(fieldType: string | null | undefined): TypeFamily {
  const t = (fieldType ?? '').toLowerCase();
  if (!t) return 'other';
  if (
    /\b(tinyint|smallint|mediumint|int|integer|bigint|serial|bigserial)\b/.test(
      t,
    )
  ) {
    return 'integer';
  }
  if (/decimal|numeric|float|double|real|money|number/.test(t)) return 'number';
  if (/date|time|timestamp/.test(t)) return 'date';
  if (/bool/.test(t)) return 'boolean';
  if (/binary|blob|bytea|image/.test(t)) return 'binary';
  if (/char|text|string|clob|uuid|enum|json|xml/.test(t)) return 'text';
  return 'other';
}

function isNumber(v: unknown): v is number | bigint {
  return typeof v === 'number' || typeof v === 'bigint';
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) {
    return Number(v.trim());
  }
  return null;
}

/** Text of a sampled value for the text comparison path (never
 *  Object#toString); null/undefined are not values. */
function renderValue(v: unknown): string {
  if (typeof v === 'string') return v;
  if (isNumber(v) || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString();
  return JSON.stringify(v) ?? '';
}

function isEmpty(v: unknown): boolean {
  return (
    v === null || v === undefined || (typeof v === 'string' && v.trim() === '')
  );
}

/** fk_values.py::_comparable: numbers when the key is numeric and every FK
 *  value reads as one (so "42" in a text FK finds 42); otherwise rendered
 *  text with surrounding spaces trimmed (one-argument SQL TRIM). */
function comparableSets(
  fk: readonly unknown[],
  key: readonly unknown[],
): { fkSet: Set<number | string>; keySet: Set<number | string> } {
  const numeric = key.every(isNumber) && fk.every((v) => asNumber(v) !== null);
  const of = (v: unknown): number | string =>
    numeric ? (asNumber(v) as number) : renderValue(v).replace(/^ +| +$/g, '');
  return {
    fkSet: new Set(fk.map(of)),
    keySet: new Set(key.map(of)),
  };
}

function columnValues(
  sample: TableSample | undefined,
  field: string,
): unknown[] {
  if (!sample) return [];
  const index = sample.columns.indexOf(field);
  if (index < 0) return [];
  const out: unknown[] = [];
  for (const row of sample.rows) {
    const v = row[index];
    if (!isEmpty(v)) out.push(v);
  }
  return out;
}

/** Sample containment and whether the sample may settle the pair. */
function sampleContainment(
  fk: readonly unknown[],
  key: readonly unknown[],
  keyComplete: boolean,
): { share: number | null; mayDrop: boolean } {
  if (fk.length < MIN_NON_NULL || key.length < MIN_NON_NULL) {
    return { share: null, mayDrop: false };
  }
  const { fkSet, keySet } = comparableSets(fk, key);
  if (fkSet.size === 0 || keySet.size === 0)
    return { share: null, mayDrop: false };
  let matched = 0;
  for (const v of fkSet) if (keySet.has(v)) matched++;
  return { share: matched / fkSet.size, mayDrop: keyComplete };
}

/** Crude plural stem so customer meets customers and country meets
 *  countries (ies → y, trailing s dropped; "address" keeps its ss). */
function stem(t: string): string {
  if (t.length > 3 && t.endsWith('ies')) return `${t.slice(0, -3)}y`;
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) {
    return t.slice(0, -1);
  }
  return t;
}

function tokenMatches(a: string, b: string): boolean {
  if (a === b) return true;
  const sa = stem(a);
  const sb = stem(b);
  if (sa === sb) return true;
  const [short, long] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
  return short.length >= 3 && long.startsWith(short);
}

/** |tokens(a) ∩ tokens(b)|, a >= 3-char prefix counting as a match. */
export function nameAffinity(a: string[], b: string[]): number {
  let n = 0;
  for (const x of a) if (b.some((y) => tokenMatches(x, y))) n++;
  return n;
}

interface ColumnInfo {
  field: SuggestField;
  profile: FieldProfile;
  values: unknown[];
  family: TypeFamily;
  /** Declared text whose sampled values are all numeric — may pair an
   *  integer key. */
  numericText: boolean;
}

function columnInfos(t: SuggestTable, samples: RelationSamples): ColumnInfo[] {
  const sample = samples.get(t.tableName);
  const columns = t.fields.map((f) => f.fieldName);
  const profiles = sample
    ? profileColumns(columns, sample.rows, {
        fieldTypes: Object.fromEntries(
          t.fields.map((f) => [f.fieldName, f.fieldType ?? '']),
        ),
      })
    : [];
  return t.fields.map((field, i) => {
    const profile: FieldProfile = profiles[i] ?? {
      field: field.fieldName,
      fieldType: field.fieldType,
      isPrimaryKey: field.isPrimaryKey,
      sampledRows: 0,
      nonNull: 0,
      uniqueCount: 0,
      uniqueRatio: 0,
      nullRatio: 1,
      numericRatio: 0,
      timeRatio: 0,
      boolRatio: 0,
      allIntegers: true,
      minValue: null,
      maxValue: null,
    };
    const values = columnValues(sample, field.fieldName);
    let family = typeFamilyOf(field.fieldType);
    const numericText =
      family === 'text' &&
      profile.nonNull >= MIN_NON_NULL &&
      profile.numericRatio === 1 &&
      profile.allIntegers;
    if (family === 'other' && profile.nonNull >= MIN_NON_NULL) {
      // No usable declared type: read the family off the sample.
      if (profile.numericRatio >= 0.95 && profile.allIntegers)
        family = 'integer';
      else if (profile.timeRatio >= 0.9) family = 'date';
      else if (profile.boolRatio >= 0.9) family = 'boolean';
      else if (
        profile.numericRatio + profile.timeRatio + profile.boolRatio <
        0.5
      ) {
        family = 'text';
      }
    }
    return { field, profile, values, family, numericText };
  });
}

/** Key columns of a table: its primary keys, or without one every column
 *  that is >= 98% unique on a sample of >= MIN_NON_NULL values. */
function keyColumns(t: SuggestTable, samples: RelationSamples): ColumnInfo[] {
  const infos = columnInfos(t, samples);
  const pks = infos.filter((c) => c.field.isPrimaryKey);
  if (pks.length > 0) return pks;
  return infos.filter(
    (c) =>
      c.profile.nonNull >= MIN_NON_NULL &&
      c.profile.uniqueRatio >= UNIQUE_KEY_RATIO,
  );
}

function compatible(c: ColumnInfo, k: ColumnInfo): boolean {
  if (
    c.family === k.family &&
    (c.family === 'integer' || c.family === 'text')
  ) {
    return true;
  }
  return c.family === 'text' && c.numericText && k.family === 'integer';
}

/** Different declared families: the probe compares them as text on retry. */
export function familiesDiffer(
  fromType: string | null,
  toType: string | null,
): boolean {
  return typeFamilyOf(fromType) !== typeFamilyOf(toType);
}

function byProbeOrder(a: RelationCandidate, b: RelationCandidate): number {
  return (
    b.affinity - a.affinity ||
    (b.containmentSample ?? -1) - (a.containmentSample ?? -1) ||
    a.fromTable.localeCompare(b.fromTable) ||
    a.fromField.localeCompare(b.fromField) ||
    a.toTable.localeCompare(b.toTable) ||
    a.toField.localeCompare(b.toField)
  );
}

/** Phase 1. Every candidate FK → key pair worth a probe, in probe order
 *  (affinity, then sample containment), plus the ones the sample settled.
 *  Columns already on the FK side of a stored edge, and pairs already stored
 *  in either direction, are never offered again. */
export function planRelationProbes(
  tables: readonly SuggestTable[],
  edges: readonly TableRelationEdge[],
  samples: RelationSamples,
): RelationCandidate[] {
  const fkSides = new Set(edges.map((e) => `${e.fromTable}.${e.fromField}`));
  const storedPairs = new Set<string>();
  for (const e of edges) {
    storedPairs.add(`${e.fromTable}.${e.fromField}|${e.toTable}.${e.toField}`);
    storedPairs.add(`${e.toTable}.${e.toField}|${e.fromTable}.${e.fromField}`);
  }
  const checked = tables.filter((t) => t.checked);
  const keysByTable = new Map<string, ColumnInfo[]>();
  for (const t of checked) keysByTable.set(t.tableName, keyColumns(t, samples));

  const out: RelationCandidate[] = [];
  for (const t of checked) {
    const infos = columnInfos(t, samples);
    for (const c of infos) {
      if (
        !c.field.checked ||
        c.field.isPrimaryKey ||
        fkSides.has(`${t.tableName}.${c.field.fieldName}`)
      ) {
        continue;
      }
      if (c.family !== 'integer' && c.family !== 'text') continue;
      const ambiguous = isValueSearchAmbiguous(c.field.fieldName, c.values);
      const tokens = relationNameTokens(c.field.fieldName);
      for (const [keyTable, keys] of keysByTable) {
        const selfReference = keyTable === t.tableName;
        const affinity = selfReference
          ? 0
          : nameAffinity(tokens, relationNameTokens(keyTable));
        for (const k of keys) {
          if (selfReference && k.field.fieldName === c.field.fieldName)
            continue;
          const pair = `${t.tableName}.${c.field.fieldName}|${keyTable}.${k.field.fieldName}`;
          if (storedPairs.has(pair)) continue;
          if (!compatible(c, k)) continue;
          // Short values / label columns coincide with every dense key —
          // a table's own id included — so they need name affinity, self-
          // reference or not (auto-ontology lets only an LLM pick stand there).
          if (affinity === 0 && ambiguous) continue;
          const denseKey = isDenseKey(k.profile);
          const { share, mayDrop } = sampleContainment(
            c.values,
            k.values,
            samples.get(keyTable)?.complete ?? false,
          );
          const confirmed = share !== null && share >= MIN_CONTAINMENT;
          if (affinity === 0 && !selfReference) {
            // Value-only: a dense key would hold these values whatever they
            // meant — without a model to judge meaning, only a non-dense
            // key the sample already confirmed may stand.
            if (denseKey || !confirmed) continue;
          } else if (!confirmed && mayDrop && share !== null) {
            continue;
          }
          out.push({
            fromTable: t.tableName,
            fromField: c.field.fieldName,
            toTable: keyTable,
            toField: k.field.fieldName,
            affinity,
            containmentSample: share,
            selfReference,
            denseKey,
            confirmedBySample: confirmed,
            reasonKey: selfReference
              ? 'self_reference'
              : affinity > 0
                ? 'name_and_values'
                : 'values_only',
          });
        }
      }
    }
  }
  return out.sort(byProbeOrder);
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Phase 3. Confirmed pairs → suggestions, one group per FK column: the
 *  best is `default` and lists the rest as `competing`; every other
 *  confirmed pair is still returned (default: false) so the admin sees all. */
export function buildRelationSuggestions(
  confirmed: readonly ConfirmedCandidate[],
): RelationSuggestion[] {
  const groups = new Map<string, ConfirmedCandidate[]>();
  for (const c of confirmed) {
    const key = `${c.fromTable}.${c.fromField}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const of = (c: ConfirmedCandidate, def: boolean): RelationSuggestion => ({
    from_table: c.fromTable,
    from_field: c.fromField,
    to_table: c.toTable,
    to_field: c.toField,
    confidence: c.denseKey || c.reasonKey === 'values_only' ? 'medium' : 'high',
    containment: round4(c.containment),
    containment_source: c.containmentSource,
    self_reference: c.selfReference,
    default: def,
    reason_key: c.reasonKey,
  });
  const out: RelationSuggestion[] = [];
  for (const list of groups.values()) {
    const sorted = [...list].sort(
      (a, b) =>
        b.affinity - a.affinity ||
        b.containment - a.containment ||
        a.toTable.localeCompare(b.toTable) ||
        a.toField.localeCompare(b.toField),
    );
    const [best, ...rest] = sorted;
    out.push({
      ...of(best, true),
      ...(rest.length > 0 && {
        competing: rest.map((r) => ({
          to_table: r.toTable,
          to_field: r.toField,
          containment: round4(r.containment),
        })),
      }),
    });
    for (const r of rest) out.push(of(r, false));
  }
  return out;
}
