// pipeline-gates — the single registry of the SQL pipeline's rejection
// gates. A gate is one point inside a runCore round that can reject the
// current SQL; its stable id surfaces as the `stage` field of SSE
// `sql-retry` frames, of the rejected-attempt records in the execution
// details, and of the attempts fed back to the LLM (`renderSqlFeedback`).
//
// Adding a gate: register one entry here, extend the `SqlRetryStage` union
// in llm/sql-feedback.ts with the same id, add its zh/en messages to
// chat-messages.ts, and check it inside runCore before the next stage
// runs. The compile-time lockstep below fails the build when the registry
// and SqlRetryStage drift apart; the spec keeps the message keys honest.
//
// Known limitations: `retryable` is metadata only — runCore decides
// retries itself; ids are contractual (frontend renders them and old
// ChatLog detail payloads keep them), so never rename one.
import type { SqlRetryStage } from '../llm/sql-feedback';
import type { ChatMessages } from './chat-messages';

/** chat-messages key naming this gate's user-facing failure message. */
type GateMessageKey = keyof ChatMessages;

export interface PipelineGateDef {
  /** Stable id — also the SSE `sql-retry.stage` value. Never rename. */
  readonly id: SqlRetryStage;
  /** Position inside one runCore round; gates run in ascending order. */
  readonly order: number;
  /** Rejection enters the LLM regeneration loop (can exhaust
   *  `retry.max_rounds`). Non-retryable edges (quota, clarify) are NOT
   *  gates and stay out of this registry. */
  readonly retryable: boolean;
  /** chat-messages keys this gate can fail with (zh/en parity is
   *  asserted by the spec). */
  readonly userMessageKeys: readonly GateMessageKey[];
}

export const PIPELINE_GATES = {
  /** generate_sql returned nothing usable (bad JSON / empty sql / success=false). */
  generate: {
    id: 'generate',
    order: 0,
    retryable: true,
    userMessageKeys: ['sqlGenNoResult', 'sqlGenFailed', 'sqlEmpty'],
  },
  /** SqlSafetyService rejected the raw SQL. */
  safety: {
    id: 'safety',
    order: 1,
    retryable: true,
    userMessageKeys: ['sqlSafetyFailed'],
  },
  /** Column permissions denied a referenced column — runs on the RAW
   *  generated SQL BEFORE the row-permission merge, so the injected
   *  filter columns are never misattributed to the user's query. */
  column: {
    id: 'column',
    order: 3,
    retryable: true,
    userMessageKeys: ['columnPermissionDenied'],
  },
  /** Row-permission layer: filter generation failed, the merge result was
   *  unusable, a fragment vanished from the merged SQL, or the re-safety
   *  check on the merged SQL failed. */
  filter: {
    id: 'filter',
    order: 4,
    retryable: true,
    userMessageKeys: [
      'filterGenFailed',
      'filterMergeUnusable',
      'filterFragmentGone',
      'filterSafetyFailed',
    ],
  },
  /** Intent cross-check (intent_check.enabled, default off): the LLM
   *  judged the candidate SQL as not answering the question. Also runs on
   *  the raw SQL; an unusable verdict fails open. */
  intent: {
    id: 'intent',
    order: 2,
    retryable: true,
    userMessageKeys: ['intentCheckFailed'],
  },
  /** Datasource execution threw (retryable errors only — unreachable
   *  databases and other non-retryable failures exit the loop directly). */
  execute: {
    id: 'execute',
    order: 5,
    retryable: true,
    userMessageKeys: ['sqlExecFailed'],
  },
} as const satisfies Record<string, PipelineGateDef>;

export type PipelineGateId = keyof typeof PIPELINE_GATES;

// Compile-time lockstep: the registry must cover every SqlRetryStage and
// carry no extra ids.
type RegistryCoversStages = Record<SqlRetryStage, PipelineGateDef>;
const registryTypecheck: RegistryCoversStages = PIPELINE_GATES;
void registryTypecheck;

export const PIPELINE_GATE_IDS = Object.keys(
  PIPELINE_GATES,
) as PipelineGateId[];

/** Gates in pipeline order. */
export function pipelineGatesInOrder(): readonly PipelineGateDef[] {
  return PIPELINE_GATE_IDS.map((id) => PIPELINE_GATES[id]).sort(
    (a, b) => a.order - b.order,
  );
}

/** The registered gate for a stage value, or undefined for unknown values
 *  (defensive — callers render the raw stage instead of crashing). */
export function gateByStage(stage: string): PipelineGateDef | undefined {
  return (PIPELINE_GATES as Record<string, PipelineGateDef | undefined>)[stage];
}
