// sql-retry.spec — the retry-or-stop policy of one rejected SQL attempt and
// the shape of the `sql-retry` frame (it must name the registered gate).
import { chatMessages } from './chat-messages';
import { PIPELINE_GATE_IDS, PIPELINE_GATES } from './pipeline-gates';
import { onSqlRejected, type SqlAttemptFailure } from './sql-retry';

const msgs = chatMessages('en');
const base = { sql: 'SELECT 1', error: 'boom', cause: 'it failed' };

function run(
  spent: number,
  maxRounds: number,
  gate: SqlAttemptFailure['gate_id'] = 'execute_retryable',
  extra: Partial<SqlAttemptFailure> = {},
) {
  const failures: SqlAttemptFailure[] = [];
  const it = onSqlRejected(
    failures,
    spent,
    maxRounds,
    { ...base, ...extra, gate },
    msgs,
  );
  const frames = [];
  let step = it.next();
  while (!step.done) {
    frames.push(step.value);
    step = it.next();
  }
  return { result: step.value, frames, failures };
}

describe('onSqlRejected', () => {
  it('records the attempt and announces the gate when another round may run', () => {
    const { result, frames, failures } = run(0, 4, 'safety_table_whitelist');
    expect(result).toBeNull();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      stage: 'safety',
      gate_id: 'safety_table_whitelist',
      sql: 'SELECT 1',
      error: 'boom',
      cause: 'it failed',
    });
    expect(frames).toHaveLength(1);
    expect(frames[0].type).toBe('sql-retry');
    expect(frames[0].data).toMatchObject({
      round: 1,
      max_rounds: 4,
      stage: 'safety',
      gate_id: 'safety_table_whitelist',
      error: 'boom',
    });
    expect((frames[0].data as { msg: string }).msg.length).toBeGreaterThan(0);
  });

  it('stops without a frame for a non-retryable rejection', () => {
    const { result, frames, failures } = run(0, 4, 'execute_fatal', {
      nonRetryable: true,
    });
    expect(result).toBe('it failed');
    expect(frames).toEqual([]);
    expect(failures).toEqual([]);
  });

  it('stops with the spent-budget text once the round budget is used up', () => {
    expect(run(4, 4).result).toBe(msgs.sqlRetryExhausted(4, 'it failed'));
    expect(run(4, 4).frames).toEqual([]);
    // No round ever ran (retry.max_rounds = 0): the stage's own text.
    expect(run(0, 0).result).toBe('it failed');
  });

  it('maps every registered gate to the stage of its registry record', () => {
    for (const id of PIPELINE_GATE_IDS) {
      const { frames } = run(
        0,
        4,
        id,
        PIPELINE_GATES[id].retryable ? {} : { nonRetryable: false },
      );
      const data = frames[0].data as { stage: string; gate_id: string };
      expect(data.gate_id).toBe(id);
      expect(data.stage).toBe(PIPELINE_GATES[id].stage);
    }
  });
});
