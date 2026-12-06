// sql-retry — bookkeeping of the SQL regeneration loop. One rejected attempt
// is appended to the round's failure list (rendered into the next
// generate_sql prompt by renderSqlFeedback) and announced on the stream as a
// `sql-retry` frame that names the registered gate (pipeline-gates) which
// rejected it. PURE: no service state, so the policy is unit-testable.
import type { SqlGateId, SqlRetryStage } from '../llm/sql-feedback';
import type { ChatSseEvent } from './chat-sse-event';
import type { ChatMessages } from './chat-messages';
import { PIPELINE_GATES } from './pipeline-gates';

/** One rejected SQL attempt plus what the pipeline does with it. */
export interface SqlAttemptFailure {
  stage: SqlRetryStage;
  /** Registered checkpoint that rejected the attempt. */
  gate_id: SqlGateId;
  /** The rejected SQL; '' when the model returned none. */
  sql: string;
  /** Error text fed back to the LLM (never empty). */
  error: string;
  /** Localized stage message: the `sql-retry` frame's cause, and what is
   *  persisted on the record when the run fails. */
  cause: string;
  nonRetryable?: boolean;
}

/** The gate that rejected a round, as persisted on its ChatLog row. */
export interface RejectedGate {
  id: SqlGateId;
  error: string;
}

/**
 * Register `rejection` and yield the `sql-retry` frame. Returns the final
 * error text when the loop must stop (a non-retryable rejection, or the
 * round budget is spent), or null when the caller should run another round.
 */
export function* onSqlRejected(
  failures: SqlAttemptFailure[],
  spent: number,
  maxRounds: number,
  rejection: Omit<SqlAttemptFailure, 'stage' | 'gate_id'> & {
    gate: SqlGateId;
  },
  msgs: ChatMessages,
): Generator<ChatSseEvent, string | null> {
  const { gate, ...rest } = rejection;
  const def = PIPELINE_GATES[gate];
  const attempt: SqlAttemptFailure = {
    ...rest,
    stage: def.stage,
    gate_id: def.id,
  };
  if (attempt.nonRetryable) {
    return attempt.cause;
  }
  if (spent >= maxRounds) {
    return spent >= 1
      ? msgs.sqlRetryExhausted(spent, attempt.cause)
      : attempt.cause;
  }
  failures.push(attempt);
  yield {
    type: 'sql-retry',
    data: {
      round: spent + 1,
      max_rounds: maxRounds,
      stage: attempt.stage,
      gate_id: attempt.gate_id,
      error: attempt.error,
      msg: msgs.sqlRetry(spent + 1, maxRounds, attempt.cause),
    },
  };
  return null;
}
