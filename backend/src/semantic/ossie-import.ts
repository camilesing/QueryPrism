/** ossie-import — Apache Ossie semantic-model YAML → the row shapes the two
 *  existing import services already accept (semantic-layer dev plan M5;
 *  NVIDIA auto-ontology `dal/model_interchange.py` is the reference for the
 *  mapping, re-implemented — not copied — for TS).
 *
 *  PURE: YAML parsing and row shaping only. Validation, upsert, versioning and
 *  layer authority stay in SemanticImportService.importJson /
 *  MetricImportService.importJsonMetrics — the converter never writes.
 *
 *  Mapping (first version):
 *  - `semantic_model.tables[]`  → one `table` row each (meaning = description,
 *    falling back to the table name; aliases = `aliases` / `synonyms`), plus
 *    one `field` row per column that carries a description or synonyms
 *    (role `other` unless the column names a known role).
 *  - `semantic_model.measures[]` → an `atomic` metric row when the expression
 *    is exactly `AGG(table.col)` (AGG ∈ SUM / COUNT / COUNT_DISTINCT — also
 *    `COUNT(DISTINCT x)` — / AVG / MAX / MIN, any case, optional quotes, the
 *    table taken from the measure's `dataset` / `table` when omitted). Any
 *    other expression is a per-measure failure (`nonAtomicReason`), never a
 *    silent guess — derived / composite measures are out of scope here.
 *  - Everything else in the document (ontology, mapping, zones, unknown
 *    keys) is ignored.
 *
 *  Known limitations (next to the code that owns them): import only, no
 *  export; one Ossie dialect (the `semantic_model` document); no expression
 *  equivalence beyond whitespace / case / quote normalization (no SQL AST
 *  comparison); a measure's code is derived from its name (ASCII slug, else a
 *  stable digest) because Ossie carries none; table / field existence is the
 *  caller's check (ossie-import.service.ts). */
import { parse as parseYaml } from 'yaml';
import type { MetricImportRow } from './metric-import.service';
import type { SemanticImportRow } from './semantic-import.service';

const AGGREGATIONS: Record<
  string,
  NonNullable<MetricImportRow['aggregation']>
> = {
  sum: 'SUM',
  count: 'COUNT',
  count_distinct: 'COUNT_DISTINCT',
  avg: 'AVG',
  max: 'MAX',
  min: 'MIN',
};

/** `AGG([table.]col)` / `COUNT(DISTINCT [table.]col)` → its parts, else null. */
const ATOMIC_EXPR =
  /^\s*(sum|count_distinct|count|avg|max|min)\s*\(\s*(distinct\s+)?["'`[]?([\w$]+)["'`\]]?(?:\s*\.\s*["'`[]?([\w$]+)["'`\]]?)?\s*\)\s*$/i;

export interface AtomicExpression {
  aggregation: NonNullable<MetricImportRow['aggregation']>;
  /** null when the expression names the column alone. */
  table: string | null;
  column: string;
}

export interface OssieConversionFailure {
  row: string;
  reason: string;
}

export interface OssieConversion {
  semantics: SemanticImportRow[];
  metrics: MetricImportRow[];
  failures: OssieConversionFailure[];
}

/** Parse YAML text (JSON is a YAML subset, so a JSON document works too). */
export function parseOssieYaml(text: string): unknown {
  return parseYaml(text);
}

/** An Apache Ossie semantic-model document: an object with a `semantic_model`
 *  object. Used for the auto-detection of the /meta import routes. */
export function isOssieDocument(
  doc: unknown,
): doc is { semantic_model: Record<string, unknown> } {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc))
    return false;
  const sm = (doc as Record<string, unknown>).semantic_model;
  return typeof sm === 'object' && sm !== null && !Array.isArray(sm);
}

/** `count(distinct orders.id)` → COUNT_DISTINCT; `SUM(amount)` → table null.
 *  DISTINCT is accepted inside COUNT only: the atomic model has no
 *  SUM_DISTINCT, so `sum(DISTINCT x)` could only arrive as a plain SUM and
 *  silently change the measure — it is refused like any other expression. */
export function parseAtomicExpression(expr: string): AtomicExpression | null {
  const m = ATOMIC_EXPR.exec(expr);
  if (!m) return null;
  const fn = m[1].toLowerCase();
  const distinct = !!m[2];
  const first = m[3];
  const second = m[4];
  // `AGG(table.col)`: two identifiers → table + column; one → column only
  const [table, column] = second ? [first, second] : [null, first];
  if (distinct && fn !== 'count' && fn !== 'count_distinct') return null;
  if (fn === 'count' && distinct) {
    return { aggregation: 'COUNT_DISTINCT', table, column };
  }
  if (fn === 'count_distinct' && !distinct) {
    return { aggregation: 'COUNT_DISTINCT', table, column };
  }
  return { aggregation: AGGREGATIONS[fn], table, column };
}

/** Metric code from a measure name: Ossie carries none. Lower-case ASCII
 *  slug; a non-Latin name collapses to a stable digest so two measures never
 *  share a code (same scheme as semantic-proposal's metricCode). */
export function ossieCode(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return slug || `msr_${fnv1a(name)}`;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (const ch of text) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const list = (v: unknown): string[] | undefined => {
  const out = (
    Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，]/) : []
  )
    .map((s) => str(s))
    .filter(Boolean);
  return out.length > 0 ? out : undefined;
};
const arr = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? v.filter(
        (x): x is Record<string, unknown> =>
          typeof x === 'object' && x !== null && !Array.isArray(x),
      )
    : [];

export interface ConvertOptions {
  datasourceId: number;
  /** Per-row scope for every produced row (default WORKSPACE, as everywhere). */
  scope?: string;
  /** Localized reason for a measure whose expression is not atomic. */
  nonAtomicReason: string;
}

/** Shape the document into semantic + metric import rows and per-item failures. */
export function convertOssieDocument(
  doc: unknown,
  o: ConvertOptions,
): OssieConversion {
  const sm = isOssieDocument(doc) ? doc.semantic_model : {};
  const semantics: SemanticImportRow[] = [];
  const metrics: MetricImportRow[] = [];
  const failures: OssieConversionFailure[] = [];
  const scope = o.scope;
  for (const table of arr(sm.tables)) {
    const tableName = str(table.name);
    if (!tableName) {
      failures.push({ row: 'table:<unnamed>', reason: 'ossie_table_unnamed' });
      continue;
    }
    semantics.push({
      entity_type: 'table',
      datasource_id: o.datasourceId,
      table_name: tableName,
      meaning: str(table.description) || tableName,
      aliases: list(table.aliases) ?? list(table.synonyms),
      scope,
    });
    for (const col of arr(table.columns)) {
      const fieldName = str(col.name);
      const description = str(col.description);
      const aliases = list(col.synonyms) ?? list(col.aliases);
      // a bare column carries nothing the semantic layer does not already know
      if (!fieldName || (!description && !aliases)) continue;
      const role = str(col.role).toLowerCase();
      semantics.push({
        entity_type: 'field',
        datasource_id: o.datasourceId,
        table_name: tableName,
        field_name: fieldName,
        role: ['metric', 'dimension', 'time', 'other'].includes(role)
          ? role
          : 'other',
        meaning: description || fieldName,
        aliases,
        scope,
      });
    }
  }
  for (const measure of arr(sm.measures)) {
    const name = str(measure.name);
    if (!name) {
      failures.push({
        row: 'measure:<unnamed>',
        reason: 'ossie_measure_unnamed',
      });
      continue;
    }
    const expr = str(measure.expr) || str(measure.expression);
    const parsed = parseAtomicExpression(expr);
    if (!parsed) {
      failures.push({ row: `measure:${name}`, reason: o.nonAtomicReason });
      continue;
    }
    const tableName =
      parsed.table || str(measure.dataset) || str(measure.table);
    if (!tableName) {
      failures.push({ row: `measure:${name}`, reason: o.nonAtomicReason });
      continue;
    }
    metrics.push({
      kind: 'atomic',
      code: ossieCode(name),
      name,
      description: str(measure.description) || undefined,
      datasource_id: o.datasourceId,
      table_name: tableName,
      field_name: parsed.column,
      aggregation: parsed.aggregation,
      scope,
    });
  }
  return { semantics, metrics, failures };
}
