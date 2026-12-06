// pipeline-gates.spec — registry integrity: the ids stay in lockstep with
// SqlRetryStage (compile-time in pipeline-gates.ts, runtime here), the
// userMessageKeys resolve in BOTH chat-messages locales, and the pipeline
// order is a strict sequence.
import { chatMessages } from './chat-messages';
import {
  PIPELINE_GATE_IDS,
  PIPELINE_GATES,
  gateByStage,
  pipelineGatesInOrder,
} from './pipeline-gates';

const ALL_STAGES = [
  'generate',
  'safety',
  'column',
  'filter',
  'intent',
  'execute',
] as const;

describe('PIPELINE_GATES', () => {
  it('covers exactly the SqlRetryStage union', () => {
    expect([...PIPELINE_GATE_IDS].sort()).toEqual([...ALL_STAGES].sort());
  });

  it('orders the gates as runCore runs them (generate → safety → column → filter → intent → execute)', () => {
    expect(pipelineGatesInOrder().map((g) => g.id)).toEqual([
      'generate',
      'safety',
      'intent',
      'column',
      'filter',
      'execute',
    ]);
  });

  it('gives every gate at least one user message present in both locales', () => {
    const zh = chatMessages('zh-CN');
    const en = chatMessages('en');
    for (const id of ALL_STAGES) {
      const gate = PIPELINE_GATES[id];
      expect(gate.userMessageKeys.length).toBeGreaterThan(0);
      for (const key of gate.userMessageKeys) {
        expect(key in zh).toBe(true);
        expect(key in en).toBe(true);
        expect(String(zh[key])).not.toBe('');
        expect(String(en[key])).not.toBe('');
      }
    }
  });

  it('keeps every gate retryable (all current gates feed the LLM loop)', () => {
    for (const id of ALL_STAGES) {
      expect(PIPELINE_GATES[id].retryable).toBe(true);
    }
  });

  it('resolves known stages via gateByStage and rejects unknown ones', () => {
    expect(gateByStage('safety')?.id).toBe('safety');
    expect(gateByStage('fragment')).toBeUndefined();
    expect(gateByStage('')).toBeUndefined();
  });

  it('never reuses an order value', () => {
    const orders = pipelineGatesInOrder().map((g) => g.order);
    expect(new Set(orders).size).toBe(orders.length);
  });
});
