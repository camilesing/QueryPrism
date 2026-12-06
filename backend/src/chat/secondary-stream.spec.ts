import type { LlmGenEvent } from '../llm/generator.service';
import type { ChatSseEvent } from './chat-sse-event';
import {
  checkAnswer,
  consistencyInfo,
  rewriteAnalysisOnce,
  streamSecondary,
  toDetailJson,
  type SecondaryStreamDeps,
} from './secondary-stream';

async function* fromEvents(events: LlmGenEvent[]): AsyncGenerator<LlmGenEvent> {
  for (const ev of events) {
    yield ev;
    await Promise.resolve(); // a real provider never resolves synchronously
  }
}

function makeDeps(
  generate: jest.Mock,
  overrides: Partial<SecondaryStreamDeps> = {},
): SecondaryStreamDeps {
  return {
    generate,
    charge: (gen) => gen,
    startLog: jest.fn().mockResolvedValue(7),
    endLog: jest.fn().mockResolvedValue(undefined),
    triggerLogError: jest.fn().mockResolvedValue(undefined),
    appendAiMessage: (pre, content) => [
      ...(pre ?? []),
      { role: 'ai', content },
    ],
    tagLog: jest.fn().mockResolvedValue(undefined),
    warn: jest.fn(),
    ...overrides,
  };
}

async function drain<TReturn>(
  gen: AsyncGenerator<ChatSseEvent, TReturn>,
): Promise<{ frames: ChatSseEvent[]; ret: TReturn }> {
  const frames: ChatSseEvent[] = [];
  let ret: TReturn;
  while (true) {
    const { value, done } = await gen.next();
    if (done) {
      ret = value;
      break;
    }
    frames.push(value);
  }
  return { frames, ret };
}

const ROWS = [
  ['华东', 1200],
  ['华南', 350],
];
const QR = { columns: ['region', 'amount'], rows: ROWS };

describe('secondary-stream · streamSecondary', () => {
  it('forwards reasoning + content deltas as the frame, collects result and usage, ends the log', async () => {
    const generate = jest.fn().mockReturnValue(
      fromEvents<LlmGenEvent>([
        { type: 'messages', messages: [{ role: 'user', content: 'q' }] },
        { type: 'reasoning', delta: '思' },
        { type: 'content', delta: '答' },
        { type: 'result', data: { analysis: '答' } },
        { type: 'usage', usage: { promptTokens: 3, completionTokens: 1 } },
      ]),
    );
    const deps = makeDeps(generate);
    const { frames, ret } = await drain(
      streamSecondary(
        deps,
        7,
        { question: 'q' } as never,
        3,
        'ANALYSIS',
        'analysis-result',
        true,
      ),
    );
    expect(frames).toEqual([
      { type: 'analysis-result', data: { reasoning_content: '思' } },
      { type: 'analysis-result', data: { content: '答' } },
    ]);
    expect(ret).toMatchObject({
      reasoning: '思',
      content: '答',
      result: { analysis: '答' },
    });
    expect(ret.tokenUsage).toEqual({ promptTokens: 3, completionTokens: 1 });
    expect(generate).toHaveBeenCalledWith({ question: 'q' }, 3, 'ANALYSIS');
    expect(deps.endLog).toHaveBeenCalledWith(7, {
      reasoning: '思',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'ai', content: '答' },
      ],
      tokenUsage: { promptTokens: 3, completionTokens: 1 },
    });
    expect(deps.triggerLogError).not.toHaveBeenCalled();
  });

  it('keeps content deltas off the wire when streamContent is false (predict JSON)', async () => {
    const generate = jest.fn().mockReturnValue(
      fromEvents<LlmGenEvent>([
        { type: 'reasoning', delta: 'r' },
        { type: 'content', delta: '{"predict":' },
        { type: 'content', delta: '"x"}' },
        { type: 'result', data: { predict: 'x' } },
      ]),
    );
    const { frames, ret } = await drain(
      streamSecondary(
        makeDeps(generate),
        7,
        {} as never,
        undefined,
        'PREDICT_DATA',
        'predict-result',
        false,
      ),
    );
    expect(frames).toEqual([
      { type: 'predict-result', data: { reasoning_content: 'r' } },
    ]);
    expect(ret.content).toBe('{"predict":"x"}');
    expect(ret.result).toEqual({ predict: 'x' });
  });

  it('marks the log failed and rethrows when the generator throws', async () => {
    const generate = jest.fn().mockImplementation(async function* () {
      yield { type: 'reasoning', delta: 'a' } as LlmGenEvent;
      await Promise.resolve();
      throw new Error('provider down');
    });
    const deps = makeDeps(generate);
    await expect(
      drain(
        streamSecondary(
          deps,
          9,
          {} as never,
          1,
          'ANALYSIS',
          'analysis-result',
          true,
        ),
      ),
    ).rejects.toThrow('provider down');
    expect(deps.triggerLogError).toHaveBeenCalledWith(9);
    expect(deps.endLog).not.toHaveBeenCalled();
  });
});

describe('secondary-stream · rewriteAnalysisOnce', () => {
  const first = { analysis: '总销售额为 9999 元' };
  const flagged = checkAnswer(first.analysis, QR);

  it('emits reset, streams the rewrite and re-checks it (rewritten: true)', async () => {
    const generate = jest.fn().mockReturnValue(
      fromEvents<LlmGenEvent>([
        { type: 'content', delta: '总额 ' },
        { type: 'content', delta: '1550 元' },
        { type: 'result', data: { analysis: '总额 1550 元' } },
      ]),
    );
    const deps = makeDeps(generate);
    const { frames, ret } = await drain(
      rewriteAnalysisOnce(
        deps,
        100,
        { question: 'q' } as never,
        3,
        QR,
        first,
        flagged,
      ),
    );
    expect(frames).toEqual([
      { type: 'analysis-result', data: { reset: true } },
      { type: 'analysis-result', data: { content: '总额 ' } },
      { type: 'analysis-result', data: { content: '1550 元' } },
    ]);
    expect(ret.analysis).toEqual({ analysis: '总额 1550 元' });
    expect(ret.report).toMatchObject({ flagged: false, rewritten: true });
    expect(ret.report.matched).toEqual({ by: 'column_sum', value: 1550 });
    // the rewrite prompt carries the feedback built from the FIRST report
    expect(generate.mock.calls[0][0].consistencyFeedback).toContain(
      '"9999" (9999)',
    );
    expect(deps.startLog).toHaveBeenCalledWith(100, 'ANALYSIS');
    expect(deps.tagLog).toHaveBeenCalledWith(7, ret.report);
  });

  it('replays the first answer and keeps its report when the rewrite round throws', async () => {
    // a provider that fails before the first token — nothing to yield
    // eslint-disable-next-line require-yield
    const generate = jest.fn().mockImplementation(async function* () {
      await Promise.resolve();
      throw new Error('provider down');
    });
    const deps = makeDeps(generate);
    const { frames, ret } = await drain(
      rewriteAnalysisOnce(deps, 100, {} as never, 3, QR, first, flagged),
    );
    expect(frames).toEqual([
      { type: 'analysis-result', data: { reset: true } },
      { type: 'analysis-result', data: { content: '总销售额为 9999 元' } },
    ]);
    expect(ret).toEqual({ analysis: first, report: flagged });
    expect(deps.warn).toHaveBeenCalledWith(
      expect.stringContaining('provider down'),
    );
    expect(deps.tagLog).toHaveBeenCalledWith(7, flagged);
  });

  it('replays the first answer when the rewrite yields nothing parseable', async () => {
    const generate = jest.fn().mockReturnValue(fromEvents<LlmGenEvent>([]));
    const { frames, ret } = await drain(
      rewriteAnalysisOnce(
        makeDeps(generate),
        100,
        {} as never,
        3,
        QR,
        first,
        flagged,
      ),
    );
    expect(frames[1]).toEqual({
      type: 'analysis-result',
      data: { content: '总销售额为 9999 元' },
    });
    expect(ret.analysis).toBe(first);
  });
});

describe('secondary-stream · helpers', () => {
  it('checkAnswer passes the truncated flag and the kind through', () => {
    expect(checkAnswer('合计 1550 元', QR)).toMatchObject({
      flagged: false,
      kind: 'analysis',
      pool: { truncated: false, column_sums: 1 },
    });
    expect(checkAnswer('合计 1550 元', QR, 'predict')).toMatchObject({
      kind: 'predict',
      flagged: false,
    });
    expect(
      checkAnswer('合计 1550 元', { ...QR, truncated: true }, 'predict'),
    ).toMatchObject({
      flagged: true,
      pool: { truncated: true, column_sums: 0 },
    });
    expect(checkAnswer('合计 1550 元', null).flagged).toBe(true);
  });

  it('consistencyInfo builds the SSE info frame the banner listens for', () => {
    const r = checkAnswer('总额 1 元', { columns: ['a'], rows: [['a', 1]] });
    expect(consistencyInfo('横幅', r)).toEqual({
      type: 'info',
      data: { msg: '横幅', kind: 'consistency', check: r },
    });
  });

  it('toDetailJson returns the value untouched', () => {
    const v = { version: 1, flagged: false };
    expect(toDetailJson(v)).toBe(v);
  });
});
