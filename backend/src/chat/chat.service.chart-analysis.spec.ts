// ChatService spec — the chart, analysis / predict and recommended-question
// steps, plus quota charging and the guess-question warmer.
// The LLM generators are faked as async-iterables and every dependency is
// a jest.fn() bag — see src/testing/chat-service-harness.ts. Assertions cover
// BOTH the yielded SSE event sequence AND the ChatRecord/ChatLog persistence
// side-effects; every call runs inside a request context via run(oid, fn).
// Sibling files, one per pipeline stage: chat.service.sql / .clarify /
// .permission-audit / .chart-analysis / .records-errors .spec.ts.
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { QuotaExceededError } from '../quota/quota.service';
import { asyncFrom, collect } from '../testing/async-iterable';
import { runAs as run } from '../testing/request-context';
import type { LlmGenEvent } from '../llm/generator.service';
import {
  flush,
  happyMocks,
  makeService,
  sourceRecord,
  types,
} from '../testing/chat-service-harness';

describe('ChatService Phase 5b (analysis / predict / quick-cmd / reads)', () => {
  it('runAnalysis streams analysis + persists in-place on the source record', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));

    expect(types(events)).toBe(
      'id,info,analysis-result,analysis-result,analysis_finish',
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        analysis: '这是分析',
        // persisted next to the text: nothing to check (no figure in it)
        analysisCheck: expect.objectContaining({ flagged: false, reasons: [] }),
        error: null, // a failed earlier run must not keep the record flagged
      },
    });
    expect(m.prisma.chatLog.create).toHaveBeenCalledTimes(1);
    // ANALYSIS operate tag + error=false (startLog INSERT)
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          operate: 'ANALYSIS',
          error: false,
          localOperation: false,
        }),
      }),
    );
    // endLog UPDATE writes the accumulated reasoning + endedAt; the second
    // UPDATE tags the row with its consistency report (execution details)
    expect(m.prisma.chatLog.update).toHaveBeenCalledTimes(2);
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          reasoningContent: '分析中',
          endedAt: expect.any(Date),
        }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        detail: { consistency: expect.objectContaining({ flagged: false }) },
      },
    });
    expect(m.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '生成分析' }),
    );
  });

  it('emits a consistency info frame when the analysis headline is absent from the rows', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.generatorService.generateAnalysis.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'result', data: { analysis: '总销售额为 88888 元' } },
      ]),
    );
    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));
    const frame = events.find(
      (e) => e.type === 'info' && e.data.kind === 'consistency',
    );
    expect(frame?.data.msg).toBe(
      '回答中的某个数字与查询结果不一致，请以表格为准',
    );
    expect(frame?.data.check).toMatchObject({
      kind: 'analysis',
      flagged: true,
      reasons: ['headline_mismatch'],
      headline: { raw: '88888', value: 88888 },
      matched: null,
    });
    // The analysis itself is persisted unchanged — the flag is advisory.
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        analysis: '总销售额为 88888 元',
        analysisCheck: expect.objectContaining({
          flagged: true,
          reasons: ['headline_mismatch'],
        }),
        error: null,
      },
    });
    // rewrite_once is OFF by default: exactly one generate_analysis call
    expect(m.generatorService.generateAnalysis).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the analysis headline exists in the result rows', async () => {
    const m = makeService();
    happyMocks(m);
    const res = { columns: ['id', 'amount'], rows: [[1, 12500.5]] };
    const rec = sourceRecord({ sqlExecResult: res });
    m.prisma.chatRecord.findFirst.mockResolvedValue(rec);
    m.generatorService.generateAnalysis.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'result', data: { analysis: '销售额 12500.5 元' } },
      ]),
    );
    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));
    expect(
      events.filter((e) => e.type === 'info' && e.data.kind === 'consistency'),
    ).toEqual([]);
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          analysis: '销售额 12500.5 元',
          analysisCheck: expect.objectContaining({
            flagged: false,
            matched: { by: 'cell', value: 12500.5 },
          }),
          error: null,
        },
      }),
    );
  });

  it('runPredict streams reasoning + parsed prose, never the raw JSON envelope', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const events = await run(1, () => collect(m.service.runPredict(1, 100)));

    expect(types(events)).toBe(
      'id,info,predict-result,predict-result,predict-success,predict_finish',
    );
    // Frame 1: live thinking; frame 2: the parsed prose as ONE content frame.
    expect(events[2].data).toEqual({ reasoning_content: '预测中' });
    expect(events[3].data).toEqual({ content: '上升趋势' });
    // Regression: the raw JSON envelope must never reach the visible stream.
    for (const e of events) {
      expect(JSON.stringify(e.data)).not.toContain('predict_data');
    }
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        // `predict` is the frontend's thinking slot — persist the reasoning
        // (live sessions accumulate it there), NOT the prose (which would
        // duplicate predictContent after reload).
        predict: '预测中',
        predictContent: '上升趋势',
        predictCheck: expect.objectContaining({
          kind: 'predict',
          flagged: false,
        }),
        predictData: [{ label: 'x', value: 1 }],
        error: null,
      },
    });
    expect(m.prisma.chatLog.create).toHaveBeenCalledTimes(1);
    // PREDICT_DATA operate tag + error=false (startLog INSERT)
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          operate: 'PREDICT_DATA',
          error: false,
          localOperation: false,
        }),
      }),
    );
    // endLog UPDATE writes the accumulated reasoning + endedAt; the second
    // one tags the row with the predict consistency report.
    expect(m.prisma.chatLog.update).toHaveBeenCalledTimes(2);
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          reasoningContent: '预测中',
          endedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('runAnalysis fails when the record has no SQL result', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({ sql: null, sqlExecResult: null }),
    );

    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));

    expect(types(events)).toBe('id,error,analysis_finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '该记录缺少SQL执行结果，无法分析',
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: '该记录缺少SQL执行结果，无法分析' },
    });
  });

  it('runAnalysis 404s on a missing record', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m.service.runAnalysis(1, 999))),
    ).rejects.toThrow(NotFoundException);
  });

  it('quick-cmd /analysis <rid> dispatches to runAnalysis', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '/analysis 100')),
    );
    expect(types(events)).toBe(
      'id,info,analysis-result,analysis-result,analysis_finish',
    );
  });

  it('quick-cmd /regenerate <rid> dispatches to regenerate', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 50,
      chatId: 1,
      question: '查询所有用户',
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '/regenerate 50')),
    );
    expect(types(events)).toBe(
      'id,regenerate_record_id,question,datasource,info,sql-result,sql,brief,info,sql-data,info,chart-result,chart,finish',
    );
  });

  it('quick-cmd /predict <rid> dispatches to runPredict', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '/predict 100')),
    );
    expect(types(events)).toBe(
      'id,info,predict-result,predict-result,predict-success,predict_finish',
    );
  });

  it('quick-cmd without a rid yields an error + finish (no record created)', async () => {
    const m = makeService();
    happyMocks(m);

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '/analysis')),
    );
    expect(types(events)).toBe('error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '请指定记录ID，如 /analysis 100',
    );
    expect(m.prisma.chatRecord.create).not.toHaveBeenCalled();
  });

  it('a plain question still runs the normal pipeline (not dispatched)', async () => {
    const m = makeService();
    happyMocks(m);
    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询所有用户')),
    );
    // Normal pipeline yields sql, proving the quick-cmd branch was skipped.
    expect(types(events)).toContain('sql');
    expect(m.prisma.chatRecord.create).toHaveBeenCalledWith({
      data: { chatId: 1, oid: 1, createBy: 1, question: '查询所有用户' },
    });
  });

  it('getRecordData returns the persisted query result', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const data = await run(1, () => m.service.getRecordData(1, 100));

    // Wire shape — {fields, fields_info, data}
    // where data is an array of row objects. fields_info is null (MCB's
    // connector lacks per-column type info; the chart renderer guards it).
    expect(data).toEqual({
      fields: ['id', 'name'],
      fields_info: null,
      data: [{ id: 1, name: '张三' }],
    });
    expect(m.prisma.chatRecord.findFirst).toHaveBeenCalledWith({
      where: {
        id: 100,
        chatId: 1,
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
    });
  });

  it('getPredictData returns the persisted predict payload', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({ predictData: [{ label: 'x', value: 9 }] }),
    );
    const data = await run(1, () => m.service.getPredictData(1, 100));
    expect(data).toEqual([{ label: 'x', value: 9 }]);
  });

  it('getRecordUsage returns the ChatLogHistory shape, steps without payloads', async () => {
    const t0 = new Date('2026-01-01T00:00:00Z');
    const t1 = new Date('2026-01-01T00:00:05Z');
    const t2 = new Date('2026-01-01T00:00:10Z');
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 100,
      createdAt: t0,
      updatedAt: t2,
      logs: [
        {
          startedAt: t0,
          endedAt: t1,
          tokenUsage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
          },
        },
        {
          startedAt: t1,
          endedAt: t2,
          tokenUsage: {
            promptTokens: 20,
            completionTokens: 5,
            totalTokens: 25,
          },
        },
        // Last step still running (endedAt null) + no tokenUsage: contributes
        // neither to duration nor total_tokens; finish_time is null because the
        // last log's endedAt is null.
        { startedAt: t2, endedAt: null, tokenUsage: null },
      ],
    });

    const usage = await run(1, () => m.service.getRecordUsage(1, 100));

    // Usage wire shape: aggregates computed, every step listed with its
    // duration and without its payload (CHATX-03).
    expect(usage).toEqual({
      start_time: t0.toISOString(),
      finish_time: null,
      duration: 10, // (t1-t0) + (t2-t1) = 5 + 5; last step skipped (no endedAt)
      total_tokens: 40, // 15 + 25; last step skipped (no tokenUsage)
      steps: [
        expect.objectContaining({
          start_time: t0.toISOString(),
          duration: 5,
          total_tokens: 15,
        }),
        expect.objectContaining({
          start_time: t1.toISOString(),
          duration: 5,
          total_tokens: 25,
        }),
        expect.objectContaining({
          start_time: t2.toISOString(),
          duration: null,
          total_tokens: null,
        }),
      ],
    });
    expect(usage.steps.every((s) => !('message' in s))).toBe(true);
  });

  it('getRecentQuestions dedupes + caps', async () => {
    const m = makeService();
    m.prisma.chatRecord.findMany.mockResolvedValue([
      { question: 'q1' },
      { question: 'q2' },
      { question: 'q1' },
      { question: '' },
    ]);

    const res = await run(1, () => m.service.getRecentQuestions());

    expect(res).toEqual({ questions: ['q1', 'q2'] });
    expect(m.prisma.chatRecord.findMany).toHaveBeenCalledWith({
      where: {
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { question: true },
    });
  });

  it('exportRecordExcel returns an xlsx Buffer for a given record', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const buf = await run(1, () => m.service.exportRecordExcel(1, 100));

    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(0);
  });

  it('exportRecordExcel 400s when the record has no data', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({ sqlExecResult: null }),
    );
    await expect(
      run(1, () => m.service.exportRecordExcel(1, 100)),
    ).rejects.toThrow(BadRequestException);
  });
});

// runRecommendQuestions LIVE LLM stream (replaces the MVP
// cache-read stub): forward
// reasoning/content deltas as `recommended_question_result`, capture the
// parsed GuessResult, persist Chat.recommendedQuestion, emit one terminal
// `recommended_question` (content = JSON.stringify(string[])), then finish.
// articles_number truncates the result post-generation (safety net; the
// template also gets a {articles_number} placeholder).
describe('ChatService Phase 10e §79 (runRecommendQuestions live LLM stream)', () => {
  // Record found: returns {chatId, question} for the rid (datasourceId lives
  // on the Chat, not the ChatRecord — see schema).
  function recordFound() {
    return { chatId: 1, question: '查询所有用户' };
  }

  it('streams recommended_question_result deltas + terminal recommended_question + persists', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(recordFound());
    m.generatorService.generateGuessQuestion.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'reasoning', delta: '推测中' },
        { type: 'content', delta: '["q1"' },
        { type: 'content', delta: ',"q2"]' },
        { type: 'result', data: { questions: ['q1', 'q2'] } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );

    expect(types(events)).toBe(
      'recommended_question_result,recommended_question_result,recommended_question_result,recommended_question,finish',
    );
    // Delta frames forward reasoning_content + content (mirrors analysis-result).
    expect(events[0].data).toEqual({ reasoning_content: '推测中' });
    expect(events[1].data).toEqual({ content: '["q1"' });
    expect(events[2].data).toEqual({ content: ',"q2"]' });
    // Terminal: content is a JSON-array string starting [ and ending ].
    expect(events[3].data).toEqual({ content: '["q1","q2"]' });
    // Persisted onto Chat.recommendedQuestion (string[]).
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { recommendedQuestion: ['q1', 'q2'] },
    });
  });

  it('emits empty terminal recommended_question when record not found', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(null);

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(999)),
    );

    expect(types(events)).toBe('recommended_question,finish');
    expect(events[0].data).toEqual({ content: '[]' });
    expect(m.generatorService.generateGuessQuestion).not.toHaveBeenCalled();
    expect(m.prisma.chat.update).not.toHaveBeenCalled();
  });

  it('emits error + finish on LLM exception (no terminal recommended_question)', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(recordFound());
    m.generatorService.generateGuessQuestion.mockImplementation(() => {
      throw new Error('LLM down');
    });

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );

    expect(types(events)).toBe('error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'LLM down',
    );
    // No terminal recommended_question on error.
    expect(events.some((e) => e.type === 'recommended_question')).toBe(false);
    expect(m.prisma.chat.update).not.toHaveBeenCalled();
  });

  it('truncates questions to articles_number + persists the truncated array', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(recordFound());
    m.generatorService.generateGuessQuestion.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'result', data: { questions: ['q1', 'q2', 'q3', 'q4', 'q5'] } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100, 3)),
    );

    expect(types(events)).toBe('recommended_question,finish');
    // Truncated to the first 3 (articles_number safety net; template also gets
    // {articles_number} but LLMs aren't reliably count-accurate).
    expect(events[0].data).toEqual({ content: '["q1","q2","q3"]' });
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { recommendedQuestion: ['q1', 'q2', 'q3'] },
    });
  });
});

describe('ChatService analysis / predict edges', () => {
  it('runAnalysis 404s when the chat is missing', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m.service.runAnalysis(1, 100))),
    ).rejects.toThrow(NotFoundException);
  });

  it('runAnalysis errors when the chat has no datasource (secondary ctx precondition)', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: null,
    });

    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));

    expect(types(events)).toBe('id,error,analysis_finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '请先选择数据源',
    );
  });

  it('runAnalysis errors on an unsupported engine (secondary ctx precondition)', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'mongodb',
      tables: [],
    });

    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '不支持的数据源类型',
    );
    expect(types(events)).toBe('id,error,analysis_finish');
  });

  it('runAnalysis reports analysisNoResult when the generator returns null', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    const usage = { promptTokens: 1, completionTokens: 2, totalTokens: 3 };
    m.generatorService.generateAnalysis.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] },
        { type: 'usage', usage },
        { type: 'result', data: null },
      ]),
    );

    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));

    expect(types(events)).toBe('id,info,error,analysis_finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '分析生成未返回结果',
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: '分析生成未返回结果' },
    });
    // The generator call still completed cleanly — endLog (not triggerLogError)
    // with the usage snapshot and no error flag.
    expect(m.prisma.chatLog.update).toHaveBeenCalledTimes(1);
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tokenUsage: usage }),
      }),
    );
  });

  it('runAnalysis survives an audit failure (fire-and-forget, warn only)', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.audit.record.mockRejectedValue(new Error('audit down'));
    const warn = jest
      .spyOn(
        (m.service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);

    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));
    await flush();

    expect(types(events)).toContain('analysis_finish');
    expect(warn).toHaveBeenCalledWith('audit failed: audit down');
    warn.mockRestore();
  });

  it('runPredict 404s on a missing chat and on a missing record', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m.service.runPredict(1, 100))),
    ).rejects.toThrow(NotFoundException);

    const m2 = makeService();
    happyMocks(m2);
    m2.prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m2.service.runPredict(1, 100))),
    ).rejects.toThrow(NotFoundException);
  });

  it('runPredict fails with predict-failed when the record has no SQL result', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({ sql: null, sqlExecResult: null }),
    );

    const events = await run(1, () => collect(m.service.runPredict(1, 100)));

    expect(types(events)).toBe('id,error,predict-failed,predict_finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '该记录缺少SQL执行结果，无法分析',
    );
  });

  it('runPredict reports predictNoResult when the generator returns null', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.generatorService.generatePredict.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] },
        {
          type: 'usage',
          usage: { promptTokens: 9, completionTokens: 1, totalTokens: 10 },
        },
        { type: 'result', data: null },
      ]),
    );

    const events = await run(1, () => collect(m.service.runPredict(1, 100)));

    expect(types(events)).toBe('id,info,predict-failed,predict_finish');
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: '预测生成未返回结果' },
    });
  });

  it('runPredict persists predict: null when no reasoning was streamed', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    // Content + result but NO reasoning event → reasoning '' → predict null.
    m.generatorService.generatePredict.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'content',
          delta: '{"predict":"平稳","predict_data":[]}',
        },
        {
          type: 'result',
          data: { predict: '平稳', predictData: [] },
        },
      ]),
    );

    const events = await run(1, () => collect(m.service.runPredict(1, 100)));

    expect(types(events)).toContain('predict-success');
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        predict: null,
        predictContent: '平稳',
        predictCheck: expect.objectContaining({ flagged: false }),
        predictData: [],
        error: null,
      },
    });
  });

  it('runPredict survives an audit failure (fire-and-forget, warn only)', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.audit.record.mockRejectedValue(new Error('audit down'));
    const warn = jest
      .spyOn(
        (m.service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);

    const events = await run(1, () => collect(m.service.runPredict(1, 100)));
    await flush();

    expect(types(events)).toContain('predict-success');
    expect(warn).toHaveBeenCalledWith('audit failed: audit down');
    warn.mockRestore();
  });

  it('runAnalysisByRid resolves chatId from rid and delegates to runAnalysis', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const events = await run(1, () => collect(m.service.runAnalysisByRid(100)));

    expect(types(events)).toBe(
      'id,info,analysis-result,analysis-result,analysis_finish',
    );
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ operate: 'ANALYSIS' }),
      }),
    );
  });

  it('runPredictByRid resolves chatId from rid and delegates to runPredict', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const events = await run(1, () => collect(m.service.runPredictByRid(100)));

    expect(types(events)).toBe(
      'id,info,predict-result,predict-result,predict-success,predict_finish',
    );
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ operate: 'PREDICT_DATA' }),
      }),
    );
  });

  it('runAnalysisByRid 404s when the rid is unknown', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m.service.runAnalysisByRid(999))),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('ChatService chart step + quota charging + guess-question warmer', () => {
  it('streams chart content deltas and skips persistence when no chart result', async () => {
    const m = makeService();
    happyMocks(m);
    const usage = { promptTokens: 2, completionTokens: 2, totalTokens: 4 };
    m.generatorService.generateChart.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 's' },
          ],
        },
        { type: 'content', delta: 'chart-text' },
        { type: 'usage', usage },
        { type: 'result', data: null },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // Content deltas stream as chart-result frames; no chart event and no
    // chart persistence because chartResult is null — the turn still finishes.
    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,sql,brief,info,sql-data,info,chart-result,finish',
    );
    expect(events.find((e) => e.type === 'chart-result')!.data).toEqual({
      content: 'chart-text',
    });
    expect(
      m.prisma.chatRecord.update.mock.calls.some(
        (c) =>
          (c[0] as { data: Record<string, unknown> }).data.chart !== undefined,
      ),
    ).toBe(false);
    // Chart endLog carries the appended-AI messages + the usage snapshot.
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tokenUsage: usage,
          messages: [
            { type: 'system', queryprism_system: false, content: 's' },
            { type: 'ai', queryprism_system: false, content: 'chart-text' },
          ],
        }),
      }),
    );
  });

  it('promotes a table answer to the SQL round chart-type when the rows are a time series', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] },
        { type: 'content', delta: '{}' },
        {
          type: 'result',
          data: {
            success: true,
            sql: 'SELECT stat_date, SUM(storage_gb) AS storage_gb FROM holo_storage GROUP BY stat_date ORDER BY stat_date',
            tables: ['holo_storage'],
            chartType: 'line',
            brief: '近3天存储趋势',
          },
        },
      ]),
    );
    m.datasourceService.execSql.mockResolvedValue({
      columns: ['stat_date', 'storage_gb'],
      rows: [
        ['2026-12-26', 120],
        ['2026-12-27', 135],
        ['2026-12-28', 150],
      ],
    });
    // The chart round reads the 3 rows as "tiny" and answers a table.
    m.generatorService.generateChart.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] },
        { type: 'content', delta: '{}' },
        {
          type: 'result',
          data: { chartType: 'table', config: { title: '存储' } },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '近3天，hologress的存储有什么新趋势吗')),
    );

    // The SQL round's chart-type is handed to the chart prompt as a suggestion.
    expect(m.aiQuestionService.buildForResult).toHaveBeenCalledWith(
      expect.objectContaining({ chartType: 'line' }),
    );
    const chartUpdate = m.prisma.chatRecord.update.mock.calls
      .map((c) => (c[0] as { data: Record<string, unknown> }).data)
      .find((d) => d.chart !== undefined);
    expect(chartUpdate?.chartType).toBe('line');
    expect(chartUpdate?.chart).toMatchObject({
      type: 'line',
      title: '存储',
      axis: {
        x: { name: 'stat_date', value: 'stat_date' },
        y: [{ name: 'storage_gb', value: 'storage_gb' }],
      },
    });
    // The streamed chart event carries the promoted object too.
    const chartEvent = events.find((e) => e.type === 'chart');
    expect(JSON.parse(chartEvent!.data.content)).toMatchObject({
      type: 'line',
    });
  });

  it('keeps a table answer when the SQL round asked for a table as well', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] },
        { type: 'content', delta: '{}' },
        {
          type: 'result',
          data: {
            success: true,
            sql: 'SELECT stat_date, storage_gb FROM holo_storage ORDER BY stat_date',
            tables: ['holo_storage'],
            chartType: 'table',
            brief: '近3天存储明细',
          },
        },
      ]),
    );
    m.datasourceService.execSql.mockResolvedValue({
      columns: ['stat_date', 'storage_gb'],
      rows: [
        ['2026-12-26', 120],
        ['2026-12-27', 135],
        ['2026-12-28', 150],
      ],
    });
    m.generatorService.generateChart.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] },
        { type: 'content', delta: '{}' },
        { type: 'result', data: { chartType: 'table', config: {} } },
      ]),
    );

    await run(1, () =>
      collect(m.service.runPipeline(1, '近3天，hologress的存储有什么新趋势吗')),
    );

    const chartUpdate = m.prisma.chatRecord.update.mock.calls
      .map((c) => (c[0] as { data: Record<string, unknown> }).data)
      .find((d) => d.chart !== undefined);
    expect(chartUpdate?.chartType).toBe('table');
    expect(chartUpdate?.chart).toMatchObject({ type: 'table' });
  });

  it('skips the char reservation for an empty prompt and charges output only', async () => {
    const m = makeService();
    happyMocks(m);
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] }, // 0 chars → nothing reserved
        { type: 'content', delta: 'ab' },
        {
          type: 'result',
          data: {
            success: true,
            sql: 'SELECT * FROM users',
            tables: ['users'],
            chartType: 'bar',
            brief: '查询用户列表',
          },
        },
      ]),
    );

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    expect(m.quota.reserveChars).not.toHaveBeenCalled();
    expect(m.quota.chargeChars).toHaveBeenCalledWith(
      1,
      { type: 'user', id: 7 },
      2,
    );
  });

  it('reserves only once across repeated messages events', async () => {
    const m = makeService();
    happyMocks(m);
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    const msg = [{ type: 'system', queryprism_system: false, content: 'abcd' }];
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: msg },
        { type: 'messages', messages: msg },
        {
          type: 'result',
          data: {
            success: true,
            sql: 'SELECT 1',
            tables: [],
            chartType: 'table',
            brief: '',
          },
        },
      ]),
    );

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    expect(m.quota.reserveChars).toHaveBeenCalledTimes(1);
    expect(m.quota.reserveChars).toHaveBeenCalledWith(
      1,
      { type: 'user', id: 7 },
      4,
    );
  });

  it('survives a failing output charge (warn only, pipeline unaffected)', async () => {
    const m = makeService();
    happyMocks(m);
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    m.quota.chargeChars.mockRejectedValue(new Error('charge write failed'));
    const warn = jest
      .spyOn(
        (m.service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );
    await flush();

    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
    expect(warn).toHaveBeenCalledWith(
      'quota output charge failed: charge write failed',
    );
    warn.mockRestore();
  });

  it('rethrows a mid-stream quota exhaustion localized at the top-level catch', async () => {
    const m = makeService();
    happyMocks(m);
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    // The keyword-extraction pre-step reserves first and blows the budget.
    m.generatorService.extractKeywords.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 'abcdef' },
          ],
        },
      ]),
    );
    m.quota.reserveChars.mockRejectedValue(new QuotaExceededError(300));

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toContain('error');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '今日 LLM 交互字数预算（300 字）已用完，请明天再试或联系管理员调整',
    );
  });

  it('renders non-Error pipeline failures via String()', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: null,
      engineType: null,
      title: '新对话',
      origin: 0,
    });
    m.datasourceService.findAll.mockRejectedValue('raw string boom');

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'raw string boom',
    );
  });

  it('warms the recommended-question cache on first success (fire-and-forget)', async () => {
    const m = makeService();
    happyMocks(m);
    // Not yet cached → the background warmer runs after the finish frame.
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '新对话',
      origin: 0,
      recommendedQuestion: null,
    });
    // No prior finished question → the warmer recalls with the empty string.
    m.prisma.chatRecord.findFirst.mockResolvedValue(null);

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );
    await flush();
    await flush();

    expect(types(events)).toContain('finish');
    expect(m.generatorService.generateGuessQuestion).toHaveBeenCalled();
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { recommendedQuestion: ['推荐1'] },
    });
  });

  it('skips the cache write when the guess returns no questions', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '新对话',
      origin: 0,
      recommendedQuestion: null,
    });
    m.generatorService.generateGuessQuestion.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'result', data: null }]),
    );

    await run(1, () => collect(m.service.runPipeline(1, '查询')));
    await flush();
    await flush();

    expect(m.generatorService.generateGuessQuestion).toHaveBeenCalled();
    expect(m.prisma.chat.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          recommendedQuestion: expect.anything(),
        }),
      }),
    );
  });

  it('treats a spent budget in the warmer as a silent skip', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '新对话',
      origin: 0,
      recommendedQuestion: null,
    });
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    // The guess call's own reservation blows the budget (the extraction
    // pre-step emits no messages event, so nothing reserved before it).
    m.quota.reserveChars.mockRejectedValueOnce(new QuotaExceededError(300));
    m.generatorService.generateGuessQuestion.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 'x' },
          ],
        },
        { type: 'result', data: { questions: ['q1'] } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );
    await flush();
    await flush();

    expect(types(events)).not.toContain('error');
    expect(m.prisma.chat.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          recommendedQuestion: expect.anything(),
        }),
      }),
    );
  });

  it('aborts the warmer silently when the datasource engine is unsupported', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '新对话',
      origin: 0,
      recommendedQuestion: null,
    });
    // The main flow resolves sqlite (2 findOne calls: start + the run's
    // dsTables snapshot — the SQL loop no longer re-reads it); the warmer's
    // 3rd call sees an unmapped type → engine null → early return.
    let calls = 0;
    const sqliteDs = {
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [],
      tables: [{ id: 1, tableName: 'users', checked: true, fields: [] }],
    };
    m.datasourceService.findOne.mockImplementation(() => {
      calls += 1;
      return Promise.resolve(
        calls <= 2 ? sqliteDs : { ...sqliteDs, type: 'mongodb' },
      );
    });

    await run(1, () => collect(m.service.runPipeline(1, '查询')));
    await flush();
    await flush();

    expect(m.generatorService.generateGuessQuestion).not.toHaveBeenCalled();
    expect(m.prisma.chat.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          recommendedQuestion: expect.anything(),
        }),
      }),
    );
  });
});

describe('ChatService runRecommendQuestions edges', () => {
  it('emits the empty terminal when the chat is missing or datasource-less', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: 'q',
    });
    m.prisma.chat.findFirst.mockResolvedValue(null);

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );
    expect(types(events)).toBe('recommended_question,finish');
    expect(events[0].data).toEqual({ content: '[]' });

    const m2 = makeService();
    happyMocks(m2);
    m2.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: 'q',
    });
    m2.prisma.chat.findFirst.mockResolvedValue({ datasourceId: null });

    const events2 = await run(1, () =>
      collect(m2.service.runRecommendQuestions(100)),
    );
    expect(types(events2)).toBe('recommended_question,finish');
    expect(m2.generatorService.generateGuessQuestion).not.toHaveBeenCalled();
  });

  it('emits the empty terminal when the datasource engine is unsupported', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: 'q',
    });
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
    });
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'mongodb',
      tables: [],
    });

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );

    expect(types(events)).toBe('recommended_question,finish');
    expect(events[0].data).toEqual({ content: '[]' });
    expect(m.generatorService.generateGuessQuestion).not.toHaveBeenCalled();
  });

  it('localizes a quota exhaustion raised mid-stream', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: '查询',
    });
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    m.quota.reserveChars.mockRejectedValue(new QuotaExceededError(200));
    m.generatorService.generateGuessQuestion.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 'x' },
          ],
        },
        { type: 'result', data: { questions: ['q1'] } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );

    expect(types(events)).toBe('error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '今日 LLM 交互字数预算（200 字）已用完，请明天再试或联系管理员调整',
    );
    expect(m.prisma.chat.update).not.toHaveBeenCalled();
  });

  it('renders non-Error generator failures via String()', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: '查询',
    });
    m.generatorService.generateGuessQuestion.mockImplementation(() => {
      // deliberate non-Error throw: exercises the String(e) arm
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'raw string boom';
    });

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );

    expect(types(events)).toBe('error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'raw string boom',
    );
  });

  it('emits the empty terminal and skips persistence when no questions come back', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: '查询',
    });
    m.generatorService.generateGuessQuestion.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'result', data: null }]),
    );

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );

    expect(types(events)).toBe('recommended_question,finish');
    expect(events[0].data).toEqual({ content: '[]' });
    expect(m.prisma.chat.update).not.toHaveBeenCalled();
  });
});
