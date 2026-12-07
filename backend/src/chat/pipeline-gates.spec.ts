// pipeline-gates.spec — registry integrity: one record per SqlGateId with
// every field filled and the ids unique, every SqlRetryStage covered
// (compile-time in pipeline-gates.ts, runtime here), the userMessageKeys
// present in BOTH chat-messages locales, and the pipeline order following
// runCore.
import type { SqlGateId, SqlRetryStage } from '../llm/sql-feedback';
import { chatMessages } from './chat-messages';
import {
  PIPELINE_GATE_IDS,
  PIPELINE_GATES,
  gateById,
  pipelineGatesInOrder,
} from './pipeline-gates';

const ALL_STAGES = [
  'generate',
  'safety',
  'column',
  'filter',
  'intent',
  'execute',
] as const satisfies readonly SqlRetryStage[];

const ALL_GATE_IDS = [
  'generate_sql_unusable',
  'safety_unparsable',
  'safety_read_only',
  'safety_single_statement',
  'safety_forbidden_statement',
  'safety_table_whitelist',
  'intent_llm',
  'intent_declared',
  'filter_value_domain',
  'column_permission',
  'row_filter_merge',
  'row_filter_resafety',
  'row_filter_fragment',
  'execute_retryable',
  'execute_fatal',
] as const satisfies readonly SqlGateId[];

describe('PIPELINE_GATES', () => {
  it('holds exactly one record per gate id, keyed by that id', () => {
    expect([...PIPELINE_GATE_IDS].sort()).toEqual([...ALL_GATE_IDS].sort());
    expect(new Set(PIPELINE_GATE_IDS).size).toBe(PIPELINE_GATE_IDS.length);
    for (const id of PIPELINE_GATE_IDS) {
      expect(PIPELINE_GATES[id].id).toBe(id);
    }
  });

  it('covers every SqlRetryStage and nothing else', () => {
    const stages = new Set(pipelineGatesInOrder().map((g) => g.stage));
    expect([...stages].sort()).toEqual([...ALL_STAGES].sort());
  });

  it('fills every field of every record', () => {
    for (const id of PIPELINE_GATE_IDS) {
      const gate = PIPELINE_GATES[id];
      expect(Number.isInteger(gate.order)).toBe(true);
      expect(gate.blocking).toBe(true);
      expect(gate.layer.length).toBeGreaterThan(0);
      expect(gate.owner.length).toBeGreaterThan(0);
      expect(gate.userMessageKeys.length).toBeGreaterThan(0);
    }
    // Only the non-retryable execution error leaves the loop at once.
    expect(PIPELINE_GATES.execute_fatal.retryable).toBe(false);
    expect(
      pipelineGatesInOrder()
        .filter((g) => g.retryable)
        .map((g) => g.id),
    ).toEqual(ALL_GATE_IDS.filter((id) => id !== 'execute_fatal'));
  });

  it('orders the gates as runCore runs them', () => {
    expect(pipelineGatesInOrder().map((g) => g.stage)).toEqual([
      'generate',
      'safety',
      'safety',
      'safety',
      'safety',
      'safety',
      'intent',
      'intent',
      'intent',
      'column',
      'filter',
      'filter',
      'filter',
      'execute',
      'execute',
    ]);
  });

  it('gives every gate user messages present in both locales', () => {
    const zh = chatMessages('zh-CN');
    const en = chatMessages('en');
    for (const id of PIPELINE_GATE_IDS) {
      for (const key of PIPELINE_GATES[id].userMessageKeys) {
        expect(Object.prototype.hasOwnProperty.call(zh, key)).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(en, key)).toBe(true);
      }
    }
  });

  it('gateById resolves registered ids and rejects unknown ones', () => {
    expect(gateById('intent_llm')?.stage).toBe('intent');
    expect(gateById('execute_fatal')?.retryable).toBe(false);
    expect(gateById('nope')).toBeUndefined();
  });
});
