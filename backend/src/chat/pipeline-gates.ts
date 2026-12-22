// pipeline-gates — the single registry of the SQL pipeline's rejection
// gates. A gate is one checkpoint inside a runCore round that can reject the
// current SQL; every checkpoint gets its own record:
//   id      — the stable checkpoint id. It is the `gate_id` of SSE
//             `sql-retry` frames and of the rejected round's ChatLog.detail,
//             and the frontend renders it. Contractual: never rename one
//             (old ChatLog rows keep it) — retire it by leaving it here.
//   stage   — the coarser pipeline stage the checkpoint belongs to; also the
//             SSE `sql-retry.stage` value and the `renderSqlFeedback` label.
//   layer / blocking / owner — where the checkpoint sits, whether it rejects
//             the round, and the module that implements it.
//   userMessageKeys — chat-messages keys it can fail with.
//
// Adding a gate: add its id to `SqlGateId` (llm/sql-feedback.ts), register
// one record here, and pass `gate: '<id>'` to onSqlRejected. The
// `satisfies Record<SqlGateId, …>` below fails the build when the union and
// the registry drift apart (a missing record or an extra key), and an
// unregistered id at an onSqlRejected call site does not compile.
//
// Known limitations: `blocking` is true for every registered gate today — the
// field exists so an advisory check can never be mistaken for a blocking one.
import type { SqlGateId, SqlRetryStage } from '../llm/sql-feedback';
import type { ChatMessages } from './chat-messages';

/** chat-messages key naming this gate's user-facing failure message. */
type GateMessageKey = keyof ChatMessages;

/** Where in the pipeline the checkpoint sits. */
export type GateLayer =
  | 'llm'
  | 'safety'
  | 'intent'
  | 'permission'
  | 'execution';

/** Module that implements the check. */
export type GateOwner = 'chat' | 'datasource' | 'permission' | 'llm';

export interface PipelineGateDef {
  /** Stable checkpoint id — SSE `sql-retry.gate_id`, `ChatLog.detail.gate_id`. */
  readonly id: SqlGateId;
  /** Pipeline stage the checkpoint belongs to — also the SSE
   *  `sql-retry.stage` value. Never rename. */
  readonly stage: SqlRetryStage;
  /** Position inside one runCore round; gates run in ascending stage order. */
  readonly order: number;
  readonly layer: GateLayer;
  /** true = the round is rejected. */
  readonly blocking: boolean;
  readonly owner: GateOwner;
  /** Rejection enters the LLM regeneration loop (can exhaust
   *  `retry.max_rounds`). Non-retryable edges (quota, clarify) are NOT
   *  gates and stay out of this registry; a non-retryable execution error is
   *  a gate whose attempts never reach the loop. */
  readonly retryable: boolean;
  /** chat-messages keys this gate can fail with. */
  readonly userMessageKeys: readonly GateMessageKey[];
}

export const PIPELINE_GATES = {
  /** generate_sql returned nothing usable (bad JSON / empty sql /
   *  success=false). */
  generate_sql_unusable: {
    id: 'generate_sql_unusable',
    stage: 'generate',
    order: 0,
    layer: 'llm',
    blocking: true,
    owner: 'llm',
    retryable: true,
    userMessageKeys: ['sqlGenNoResult', 'sqlGenFailed', 'sqlEmpty'],
  },
  /** SqlSafetyService could not parse the SQL, so nothing could be proven. */
  safety_unparsable: {
    id: 'safety_unparsable',
    stage: 'safety',
    order: 1,
    layer: 'safety',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['sqlSafetyFailed'],
  },
  /** The statement is not a read-only query. */
  safety_read_only: {
    id: 'safety_read_only',
    stage: 'safety',
    order: 1,
    layer: 'safety',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['sqlSafetyFailed'],
  },
  /** More than one statement in one round. */
  safety_single_statement: {
    id: 'safety_single_statement',
    stage: 'safety',
    order: 1,
    layer: 'safety',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['sqlSafetyFailed'],
  },
  /** A forbidden construct (SELECT INTO, executable comments). */
  safety_forbidden_statement: {
    id: 'safety_forbidden_statement',
    stage: 'safety',
    order: 1,
    layer: 'safety',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['sqlSafetyFailed'],
  },
  /** A referenced table is outside the datasource's checked-table list. */
  safety_table_whitelist: {
    id: 'safety_table_whitelist',
    stage: 'safety',
    order: 1,
    layer: 'safety',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['sqlSafetyFailed'],
  },
  /** Intent cross-check (intent_check.enabled, default off): the LLM
   *  judged the candidate SQL as not answering the question. */
  intent_llm: {
    id: 'intent_llm',
    stage: 'intent',
    order: 2,
    layer: 'intent',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['intentCheckFailed'],
  },
  /** Declared-intent conformance: the SQL contradicts the intent the model
   *  declared in its generate_sql result (or the row cap the question
   *  names). Deterministic — see chat/sql-intent-verify.ts. */
  intent_declared: {
    id: 'intent_declared',
    stage: 'intent',
    order: 2,
    layer: 'intent',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: [
      'intentTopN',
      'intentTimeRange',
      'intentTimeGrain',
      'intentComparison',
      'intentGroupBy',
    ],
  },
  /** Filter value outside its field's domain (chat/sql-filter-domain-verify.ts):
   *  an `=` / `IN` literal on a dimension field with a complete cached enum
   *  domain is not one of its values. Opt-in (`domain_check.enabled`), runs
   *  on the RAW SQL right after the declared-intent check and before the
   *  LLM intent cross-check (deterministic, so a doomed round never pays
   *  for the LLM call); fails open on anything it cannot inspect. */
  filter_value_domain: {
    id: 'filter_value_domain',
    stage: 'intent',
    order: 2,
    layer: 'intent',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['filterValueNotInDomain'],
  },
  /** Join fan-out (`fanout_check.enabled`, default off; semantic-layer plan
   *  M4): an aggregate SQL JOINs two columns that both show duplicate values
   *  (chat/sql-join-fanout-verify.ts) — the join would inflate the row count
   *  and the aggregate. Deterministic, on the RAW SQL right after the domain
   *  check; fails open when a side's uniqueness cannot be judged. */
  join_fanout: {
    id: 'join_fanout',
    stage: 'intent',
    order: 2,
    layer: 'intent',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['joinFanout'],
  },
  /** Column permissions denied a referenced column — runs on the RAW
   *  generated SQL BEFORE the row-permission merge, so the injected
   *  filter columns are never misattributed to the user's query. */
  column_permission: {
    id: 'column_permission',
    stage: 'column',
    order: 3,
    layer: 'permission',
    blocking: true,
    owner: 'permission',
    retryable: true,
    userMessageKeys: ['columnPermissionDenied'],
  },
  /** Row-permission merge (LLM): the result was unusable — unparseable,
   *  `success` not the literal true, or an empty SQL. The pre-merge SQL is
   *  the one to fix. */
  row_filter_merge: {
    id: 'row_filter_merge',
    stage: 'filter',
    order: 4,
    layer: 'permission',
    blocking: true,
    owner: 'permission',
    retryable: true,
    userMessageKeys: ['filterGenFailed', 'filterMergeUnusable'],
  },
  /** The LLM-merged SQL failed the safety re-check. */
  row_filter_resafety: {
    id: 'row_filter_resafety',
    stage: 'filter',
    order: 4,
    layer: 'safety',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['filterSafetyFailed'],
  },
  /** A row-permission {table, filter} fragment did not survive the merge as
   *  an AND leaf (deleted, commented out, OR-wrapped, dead path). */
  row_filter_fragment: {
    id: 'row_filter_fragment',
    stage: 'filter',
    order: 4,
    layer: 'permission',
    blocking: true,
    owner: 'chat',
    retryable: true,
    userMessageKeys: ['filterFragmentGone'],
  },
  /** Datasource execution threw an error the LLM may be able to fix. */
  execute_retryable: {
    id: 'execute_retryable',
    stage: 'execute',
    order: 5,
    layer: 'execution',
    blocking: true,
    owner: 'datasource',
    retryable: true,
    userMessageKeys: ['sqlExecFailed'],
  },
  /** Datasource execution threw an error the LLM cannot fix (unreachable
   *  database, refused login, …) — the run fails without another round. */
  execute_fatal: {
    id: 'execute_fatal',
    stage: 'execute',
    order: 5,
    layer: 'execution',
    blocking: true,
    owner: 'datasource',
    retryable: false,
    userMessageKeys: ['sqlExecFailed'],
  },
} as const satisfies Record<SqlGateId, PipelineGateDef>;

// Compile-time lockstep: the `satisfies` clause above is the single lock —
// exactly one record per SqlGateId, no extra keys.
export type PipelineGateId = keyof typeof PIPELINE_GATES;

export const PIPELINE_GATE_IDS = Object.keys(
  PIPELINE_GATES,
) as PipelineGateId[];

/** Gates in pipeline order (stable within a stage) — the order runCore runs
 *  them, pinned by pipeline-gates.spec.ts. */
export function pipelineGatesInOrder(): readonly PipelineGateDef[] {
  return PIPELINE_GATE_IDS.map((id) => PIPELINE_GATES[id]).sort(
    (a, b) => a.order - b.order,
  );
}
