// System-wide effective embedding + clarify-gate strategy, resolved once per
// task boundary.
//
// 21 runtime parameters resolve with the priority
//   saved parameter value (SystemVariable type='parameter', name
//   '<group>.<snake_key>') > startup env > code default.
//   SystemVariable's parameter group is the store — the same store
//   chat.sample_data_enabled uses. The 4 embedding.* keys drive table /
//   datasource vector+keyword retrieval (table_enabled / table_alpha /
//   table_top_k / datasource_count); the 4 clarify.* keys drive the chat
//   pipeline's clarify gate (ask-the-user before stuffing an ambiguous
//   schema); the 5 semantic.* keys drive the semantic layer (M2 rule 2 + the
//   M3 dimension-enum collector); the 3 metric.*/naming.* keys drive the M4
//   metric-definition and naming-rule prompt injection (metric.enabled /
//   metric.max_definitions / naming.enabled); the 1 join.* key
//   (join.bridge_max_hops) caps the join-bridge BFS.
// The 1 retry.* key (retry.max_rounds) caps how many times a rejected SQL
// is fed back to the LLM and regenerated per chat run (0 = retries off).
// Not tunable (deliberately hard-coded): keyword extraction always runs —
// the extracted keywords are the ONLY match source for metric definitions,
// naming rules and the semantic prompt decoration; metric matching has no
// similarity threshold (exact keyword equality only).
// MetaDataImprove M7 adds 3 query-cost keys: quota.max_rows caps the rows
//   of ONE execSql call (the funnel every chat/dashboard/MCP query goes
//   through); cache.enabled + cache.ttl_seconds drive the SQL result cache
//   (off by default — stale-rollout safe).
//
// Parsing is STRICT on saved values:
// booleans only accept real booleans or "true"/"false" (never 0/1), counts
// only positive integers (retry.max_rounds also accepts 0 = retries off),
// alpha only a finite number in [0,1].
// An invalid saved row throws — save-side validation rejects bad input up
// front, so a load-time failure means the row was hand-edited and silently
// falling back would run a different strategy than the page displays.
import { PrismaService } from '../../database/prisma.service';
import { jsonValueToString } from '../utils/json-value';

/** Immutable snapshot — take once at the start of a chat task / background
 *  job; rules must not switch mid-task (ADR 0001). */
export interface EmbeddingConfig {
  /** Table + datasource vector generation / pre-filtering. */
  tableEnabled: boolean;
  /** Vector weight in table fusion; keyword weight is 1 - alpha. */
  tableAlpha: number;
  /** Table-recall width: how many checked tables the keyword-fused ranking
   *  keeps before rule 2 and the clarify gate run. */
  tableTopK: number;
  datasourceCount: number;
  /** Clarify gate (MetaDataImprove M1): ask the user to narrow candidate
   *  tables before stuffing the schema when the question is ambiguous. */
  clarifyEnabled: boolean;
  /** Ask only when at least this many candidate tables would be stuffed. */
  clarifyTableThreshold: number;
  /** Max tables the user may pick in one clarify answer. */
  clarifyMaxSelect: number;
  /** Max clarify pauses per record. 1 (default) = never re-ask after the
   *  first answer; >1 lets the gate/need_clarify ask again until the budget
   *  is spent (supplement texts accumulate across rounds). */
  clarifyMaxRounds: number;
  /** Semantic layer (MetaDataImprove M2 rule 2): when candidate tables have
   *  effective semantics, stuff only the top semantic.max_tables of them.
   *  Only engages when MORE candidates than this were recalled: at the
   *  defaults (table_top_k = 3, max_tables = 3) nothing is narrowed — raise
   *  the recall width or lower this cap to make it bite. */
  semanticEnabled: boolean;
  semanticMaxTables: number;
  /** Dimension-enum collector (MetaDataImprove M3.3): a field with more
   *  distinct values than this is NOT low-cardinality — the collect run
   *  skips it instead of caching a meaningless enum list. */
  semanticEnumMaxValues: number;
  /** Row cap for one DISTINCT probe: the sample is drawn from the first
   *  N rows of the table, bounding the scan cost on large tables. */
  semanticEnumScanRows: number;
  /** Per-datasource cooldown (seconds) between collect runs — the rate
   *  limit that keeps repeated clicks from hammering the source DB. */
  semanticEnumCooldown: number;
  /** Rows sampled per table when a workspace admin asks the semantic layer for
   *  field-role / enum / metric suggestions (on demand, never scheduled). */
  semanticProposalSampleRows: number;
  /** Metric system (MetaDataImprove M4): match the question's extracted
   *  keywords (exact name/alias equality) against the actor's metric
   *  dictionary and inject the matched definitions' calibers into the
   *  generate_sql prompt. */
  metricEnabled: boolean;
  /** Cap on rendered metric definitions per question (prompt budget). */
  metricMaxDefinitions: number;
  /** Data standards (M4): inject naming-dictionary standard translations
   *  whose term/alias equals an extracted keyword or a name/comment of a
   *  stuffed table into the generate_sql prompt. */
  namingEnabled: boolean;
  /** Join bridge (MetaDataImprove M3): max hops of the BFS that stuffs
   *  connecting tables between recalled tables. 1 = no intermediate tables
   *  (bridging off); 2 (default) = one connector between two stuffed tables. */
  joinBridgeMaxHops: number;
  /** Query quota (MetaDataImprove M7): row cap for ONE execSql call. The
   * funnel-level guard for agent cost — downstream agents cannot be trusted
   * to self-limit. Callers passing a smaller limit keep it; a larger one is
   * clamped to this cap. */
  quotaMaxRows: number;
  /** SQL result cache (M7): serve repeated identical effective SQL from
   * Postgres instead of re-executing. Default OFF. */
  cacheEnabled: boolean;
  /** Cache entry lifetime in seconds (M7). */
  cacheTtlSeconds: number;
  /** SQL retry loop: regeneration rounds allowed after the LLM's SQL is
   *  rejected (unusable result / safety check / row-permission merge /
   *  execution error). 0 disables retries. */
  retryMaxRounds: number;
  /** Intent cross-check gate in runCore; default OFF — one extra LLM
   *  call per round when on. */
  intentCheckEnabled: boolean;
  /** SQL-vs-declared-intent checks (the `intent` object of a generate_sql
   *  result + the row cap named in the question). Each checkpoint has its own
   *  switch; the three cheap, high-signal ones default ON, the rest OFF. */
  intentCheckTopN: boolean;
  intentCheckTimeRange: boolean;
  intentCheckTimeGrain: boolean;
  intentCheckComparison: boolean;
  intentCheckGroupBy: boolean;
  /** `analysis.rewrite_once`: when an analysis is flagged by the answer
   *  consistency check, re-run generate_analysis ONCE with the flag as
   *  feedback and keep the rewrite. Default off. */
  analysisRewriteOnce: boolean;
  /** `domain_check.enabled`: the SQL retry gate `filter_value_domain` — a
   *  literal of an `=` / `IN` predicate on a dimension field with a complete
   *  cached enum domain must be one of its values. Default off (measure the
   *  false-positive rate first). */
  domainCheckEnabled: boolean;
  /** `fanout_check.enabled`: reject an aggregate SQL whose JOIN pairs two
   *  columns that both hold duplicate values (chat/sql-join-fanout-verify.ts).
   *  Default off (measure the false-positive rate first). */
  fanoutCheckEnabled: boolean;
  /** IANA zone of the generate_sql "current time" line (`llm.timezone`);
   *  '' = the server's own zone. The only free-text parameter here. */
  llmTimezone: string;
  /** `relation.suggest_max_probes`: probe statements one relation-suggestion
   *  request may run (each candidate FK/PK pair costs one); the request also
   *  stops after 60 s, whichever comes first. */
  relationSuggestMaxProbes: number;
}

/** camelCase field → persisted parameter key. */
const PARAMETER_KEYS: Record<keyof EmbeddingConfig, string> = {
  tableEnabled: 'embedding.table_enabled',
  tableAlpha: 'embedding.table_alpha',
  tableTopK: 'embedding.table_top_k',
  datasourceCount: 'embedding.datasource_count',
  clarifyEnabled: 'clarify.enabled',
  clarifyTableThreshold: 'clarify.table_threshold',
  clarifyMaxSelect: 'clarify.max_select',
  clarifyMaxRounds: 'clarify.max_rounds',
  semanticEnabled: 'semantic.enabled',
  semanticMaxTables: 'semantic.max_tables',
  semanticEnumMaxValues: 'semantic.enum_max_values',
  semanticEnumScanRows: 'semantic.enum_scan_rows',
  semanticEnumCooldown: 'semantic.enum_cooldown',
  semanticProposalSampleRows: 'semantic.proposal_sample_rows',
  metricEnabled: 'metric.enabled',
  metricMaxDefinitions: 'metric.max_definitions',
  namingEnabled: 'naming.enabled',
  joinBridgeMaxHops: 'join.bridge_max_hops',
  quotaMaxRows: 'quota.max_rows',
  cacheEnabled: 'cache.enabled',
  cacheTtlSeconds: 'cache.ttl_seconds',
  retryMaxRounds: 'retry.max_rounds',
  intentCheckEnabled: 'intent_check.enabled',
  intentCheckTopN: 'intent.top_n',
  intentCheckTimeRange: 'intent.time_range',
  intentCheckTimeGrain: 'intent.time_grain',
  intentCheckComparison: 'intent.comparison',
  intentCheckGroupBy: 'intent.group_by',
  analysisRewriteOnce: 'analysis.rewrite_once',
  domainCheckEnabled: 'domain_check.enabled',
  fanoutCheckEnabled: 'fanout_check.enabled',
  llmTimezone: 'llm.timezone',
  relationSuggestMaxProbes: 'relation.suggest_max_probes',
};

export const EMBEDDING_PARAMETER_KEYS = Object.values(PARAMETER_KEYS);

/** Reverse lookup: persisted parameter key → config field (null when the key
 *  is not one of the registered strategy parameters). Used by the parameter
 *  save path to strict-validate embedding and clarify rows. */
export function embeddingFieldOfKey(key: string): keyof EmbeddingConfig | null {
  for (const field of Object.keys(
    PARAMETER_KEYS,
  ) as (keyof EmbeddingConfig)[]) {
    if (PARAMETER_KEYS[field] === key) return field;
  }
  return null;
}

const BOOLEAN_FIELDS = new Set<keyof EmbeddingConfig>([
  'tableEnabled',
  'clarifyEnabled',
  'semanticEnabled',
  'metricEnabled',
  'namingEnabled',
  'cacheEnabled',
  'intentCheckEnabled',
  'intentCheckTopN',
  'intentCheckTimeRange',
  'intentCheckTimeGrain',
  'intentCheckComparison',
  'intentCheckGroupBy',
  'analysisRewriteOnce',
  'domainCheckEnabled',
  'fanoutCheckEnabled',
]);
/** Free-text parameters, each validated by its own rule below. */
const STRING_FIELDS = new Set<keyof EmbeddingConfig>(['llmTimezone']);
const INTEGER_FIELDS = new Set<keyof EmbeddingConfig>([
  'datasourceCount',
  'tableTopK',
  'clarifyTableThreshold',
  'clarifyMaxSelect',
  'clarifyMaxRounds',
  'semanticMaxTables',
  'semanticEnumMaxValues',
  'semanticEnumScanRows',
  'semanticEnumCooldown',
  'semanticProposalSampleRows',
  'metricMaxDefinitions',
  'joinBridgeMaxHops',
  'quotaMaxRows',
  'cacheTtlSeconds',
  'retryMaxRounds',
  'relationSuggestMaxProbes',
]);

/** Integer fields that also accept 0 — `retry.max_rounds`: 0 = retries off.
 *  Every other count must be ≥ 1. */
const NON_NEGATIVE_INTEGER_FIELDS = new Set<keyof EmbeddingConfig>([
  'retryMaxRounds',
]);

/** Object-safe display of an invalid value for error messages. */
function showValue(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return '[object]';
    }
  }
  return String(value);
}

/** Strict parse of ONE saved value. Throws on anything shape-invalid — no
 *  silent truncation/substitution.
 *
 *  A refused value throws ParameterFormatError (I18N-02): its `message` is the
 *  Chinese text the startup log has always shown; the admin API boundary
 *  renders `parameter.<rule>` with {key, value} in the caller's language. */
export type ParameterRule =
  | 'value_invalid'
  | 'timezone_invalid'
  | 'positive_integer'
  | 'non_negative_integer'
  | 'fraction';

export class ParameterFormatError extends Error {
  constructor(
    readonly rule: ParameterRule,
    readonly key: string,
    readonly value: string,
    message: string,
  ) {
    super(message);
  }
}

const CHINESE_RULE_TEXT: Record<ParameterRule, string> = {
  value_invalid: '的值非法',
  timezone_invalid: '必须是有效的 IANA 时区（如 Asia/Shanghai）',
  positive_integer: '必须是正整数',
  non_negative_integer: '必须是非负整数',
  fraction: '必须是 [0,1] 内的数值',
};

function invalidParameter(
  rule: ParameterRule,
  field: keyof EmbeddingConfig,
  shown: string,
): never {
  const key = PARAMETER_KEYS[field];
  throw new ParameterFormatError(
    rule,
    key,
    shown,
    `参数 ${key} ${CHINESE_RULE_TEXT[rule]}: ${shown}`,
  );
}

export function parseEmbeddingParameter(
  field: keyof EmbeddingConfig,
  value: unknown,
): boolean | number | string {
  if (STRING_FIELDS.has(field)) {
    // Only strings reach here in practice (the admin API sends pval strings);
    // '' = the server's zone, anything else must be a valid IANA zone.
    if (typeof value !== 'string') {
      invalidParameter('value_invalid', field, showValue(value));
    }
    const s = value.trim();
    if (s === '') return '';
    if (s.length > 64 || !isValidTimeZone(s)) {
      invalidParameter('timezone_invalid', field, showValue(value));
    }
    return s;
  }
  if (BOOLEAN_FIELDS.has(field)) {
    if (typeof value === 'boolean') return value;
    const s =
      typeof value === 'string' ? value.trim().toLowerCase() : undefined;
    if (s === 'true') return true;
    if (s === 'false') return false;
    invalidParameter('value_invalid', field, showValue(value));
  }
  if (typeof value === 'boolean' || value === null || value === undefined) {
    invalidParameter('value_invalid', field, showValue(value));
  }
  if (INTEGER_FIELDS.has(field)) {
    // booleans/null already rejected above → string | number remain
    const s =
      typeof value === 'number' ? String(value) : (value as string).trim();
    const min = NON_NEGATIVE_INTEGER_FIELDS.has(field) ? 0 : 1;
    if (!/^[0-9]+$/.test(s) || parseInt(s, 10) < min) {
      invalidParameter(
        min === 0 ? 'non_negative_integer' : 'positive_integer',
        field,
        s,
      );
    }
    return parseInt(s, 10);
  }
  const f =
    typeof value === 'number' ? value : Number((value as string).trim());
  if (!Number.isFinite(f) || f < 0 || f > 1) {
    invalidParameter('fraction', field, showValue(value));
  }
  return f;
}

/** True when `tz` is an IANA zone Intl accepts. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Env time zone: '' when unset; an unusable value fails loud. */
function envTimeZone(name: string): string {
  const tz = (process.env[name] ?? '').trim();
  if (tz && !isValidTimeZone(tz)) {
    throw new Error(`${name} must be a valid IANA time zone: ${tz}`);
  }
  return tz;
}

function envBool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const t = v.trim().toLowerCase();
  if (t === 'true') return true;
  if (t === 'false') return false;
  return fallback;
}

function envNumber(
  name: string | undefined,
  legacy: string | undefined,
  fallback: number,
): number {
  for (const key of [name, legacy]) {
    if (!key) continue;
    const v = process.env[key];
    if (v === undefined || v === '') continue;
    const f = Number(v);
    if (Number.isFinite(f)) return f;
  }
  return fallback;
}

/** Startup (env) layer — code defaults. */
function envDefaults(): EmbeddingConfig {
  return {
    tableEnabled: envBool('TABLE_EMBEDDING_ENABLED', true),
    tableAlpha: envNumber('TABLE_EMBEDDING_ALPHA', undefined, 0.4),
    tableTopK: Math.max(
      1,
      Math.floor(envNumber('TABLE_EMBEDDING_TOP_K', undefined, 3)),
    ),
    datasourceCount: Math.max(
      1,
      Math.floor(envNumber('DS_EMBEDDING_COUNT', undefined, 10)),
    ),
    clarifyEnabled: envBool('CLARIFY_ENABLED', true),
    clarifyTableThreshold: Math.max(
      1,
      Math.floor(envNumber('CLARIFY_TABLE_THRESHOLD', undefined, 3)),
    ),
    clarifyMaxSelect: Math.max(
      1,
      Math.floor(envNumber('CLARIFY_MAX_SELECT', undefined, 3)),
    ),
    // >=1 pauses per record; 1 (default) never re-asks after the user's first
    // answer. >1 lets the gate/need_clarify ask again while budget remains.
    clarifyMaxRounds: Math.max(
      1,
      Math.floor(envNumber('CLARIFY_MAX_ROUNDS', undefined, 1)),
    ),
    semanticEnabled: envBool('SEMANTIC_ENABLED', true),
    semanticMaxTables: Math.max(
      1,
      Math.floor(envNumber('SEMANTIC_MAX_TABLES', undefined, 3)),
    ),
    semanticEnumMaxValues: Math.max(
      1,
      Math.floor(envNumber('SEMANTIC_ENUM_MAX_VALUES', undefined, 50)),
    ),
    semanticEnumScanRows: Math.max(
      1,
      Math.floor(envNumber('SEMANTIC_ENUM_SCAN_ROWS', undefined, 10000)),
    ),
    semanticEnumCooldown: Math.max(
      1,
      Math.floor(envNumber('SEMANTIC_ENUM_COOLDOWN', undefined, 60)),
    ),
    semanticProposalSampleRows: Math.max(
      1,
      Math.floor(envNumber('SEMANTIC_PROPOSAL_SAMPLE_ROWS', undefined, 200)),
    ),
    metricEnabled: envBool('METRIC_ENABLED', true),
    metricMaxDefinitions: Math.max(
      1,
      Math.floor(envNumber('METRIC_MAX_DEFINITIONS', undefined, 5)),
    ),
    namingEnabled: envBool('NAMING_ENABLED', true),
    joinBridgeMaxHops: Math.max(
      1,
      Math.floor(envNumber('JOIN_BRIDGE_MAX_HOPS', undefined, 2)),
    ),
    // M7: QUOTA_MAX_ROWS wins, legacy CHAT_LIMIT_ROWS (the pre-parameter env
    // cap DatasourceService used to read directly) feeds the default.
    quotaMaxRows: Math.max(
      1,
      Math.floor(envNumber('QUOTA_MAX_ROWS', 'CHAT_LIMIT_ROWS', 1000)),
    ),
    cacheEnabled: envBool('CACHE_ENABLED', false),
    cacheTtlSeconds: Math.max(
      1,
      Math.floor(envNumber('CACHE_TTL_SECONDS', undefined, 300)),
    ),
    retryMaxRounds: Math.max(
      0,
      Math.floor(envNumber('RETRY_MAX_ROUNDS', undefined, 4)),
    ),
    intentCheckEnabled: envBool('INTENT_CHECK_ENABLED', false),
    intentCheckTopN: envBool('INTENT_CHECK_TOP_N', true),
    intentCheckTimeRange: envBool('INTENT_CHECK_TIME_RANGE', true),
    intentCheckTimeGrain: envBool('INTENT_CHECK_TIME_GRAIN', true),
    intentCheckComparison: envBool('INTENT_CHECK_COMPARISON', false),
    intentCheckGroupBy: envBool('INTENT_CHECK_GROUP_BY', false),
    analysisRewriteOnce: envBool('ANALYSIS_REWRITE_ONCE', false),
    domainCheckEnabled: envBool('DOMAIN_CHECK_ENABLED', false),
    fanoutCheckEnabled: envBool('FANOUT_CHECK_ENABLED', false),
    llmTimezone: envTimeZone('LLM_TIMEZONE'),
    relationSuggestMaxProbes: Math.max(
      1,
      Math.floor(envNumber('RELATION_SUGGEST_MAX_PROBES', undefined, 200)),
    ),
  };
}

/** Resolve the effective config: saved parameter rows (one query) over env
 *  defaults. Rows are read raw (Json value or string via jsonValueToString)
 *  and strict-parsed; an invalid row throws. */
export async function resolveEmbeddingConfig(
  prisma: PrismaService,
): Promise<EmbeddingConfig> {
  const cfg = envDefaults();
  const rows = await prisma.systemVariable.findMany({
    where: { type: 'parameter', name: { in: EMBEDDING_PARAMETER_KEYS } },
  });
  const byName = new Map(rows.map((r) => [r.name, r.value]));
  for (const field of Object.keys(
    PARAMETER_KEYS,
  ) as (keyof EmbeddingConfig)[]) {
    const raw = byName.get(PARAMETER_KEYS[field]);
    if (raw === undefined) continue; // not saved — env/default stands
    const parsed = parseEmbeddingParameter(
      field,
      typeof raw === 'string' ? jsonValueToString(raw) : raw,
    );
    // boolean|number|string covers every field; the union-keyed write needs
    // a cast
    (cfg as Record<keyof EmbeddingConfig, boolean | number | string>)[field] =
      parsed;
  }
  return cfg;
}
