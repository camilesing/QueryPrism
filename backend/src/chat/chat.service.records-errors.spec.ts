// ChatService spec — chat / record CRUD and record reads, service helpers
// (ALS guards, history rounds, chat cap, keyword sentinels), and the
// mid-stream / dispatch failure arms.
// The LLM generators are faked as async-iterables and every dependency is
// a jest.fn() bag — see src/testing/chat-service-harness.ts. Assertions cover
// BOTH the yielded SSE event sequence AND the ChatRecord/ChatLog persistence
// side-effects; every call runs inside a request context via run(oid, fn).
// Sibling files, one per pipeline stage: chat.service.sql / .clarify /
// .permission-audit / .chart-analysis / .records-errors .spec.ts.
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { asyncFrom, collect } from '../testing/async-iterable';
import { runAs as run } from '../testing/request-context';
import type { LlmGenEvent } from '../llm/generator.service';
import { requestContextStorage } from '../common/context/request-context';
import {
  flush,
  happyMocks,
  makeService,
  pendingClarifyRecord,
  retryRounds,
  sourceRecord,
  types,
} from '../testing/chat-service-harness';
import type { ChatService } from './chat.service';

describe('ChatService CRUD (oid-scoped)', () => {
  it('start creates a chat + first_chat record and enforces the cap', async () => {
    const m = makeService();
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
    });
    m.prisma.chat.create.mockResolvedValue({ id: 5, oid: 1, title: '新对话' });
    m.prisma.chatRecord.create.mockResolvedValue({
      id: 51,
      chatId: 5,
      oid: 1,
      question: '',
      firstChat: true,
      finish: true,
    });
    m.prisma.chat.count.mockResolvedValue(1);

    const chat = await run(1, () => m.service.start({ datasourceId: 1 }));

    expect(m.prisma.chat.create).toHaveBeenCalledWith({
      data: {
        oid: 1,
        createBy: 1,
        datasourceId: 1,
        engineType: 'SQLite',
        title: '新对话',
        brief: '新对话',
        origin: 0,
      },
    });
    // create_chat seeds a finished first_chat record so the frontend
    // shows the input box on a brand-new chat.
    expect(m.prisma.chatRecord.create).toHaveBeenCalledWith({
      data: {
        chatId: 5,
        oid: 1,
        createBy: 1,
        question: '',
        firstChat: true,
        finish: true,
      },
    });
    expect(chat.id).toBe(5);
    expect(chat.records).toHaveLength(1);
    expect(chat.datasource?.name).toBe('main');
    expect(m.prisma.chat.count).toHaveBeenCalledWith({
      where: { oid: 1, createBy: 1, origin: 0 },
    });
  });

  it('start without a datasource creates no placeholder record', async () => {
    const m = makeService();
    m.prisma.chat.create.mockResolvedValue({ id: 6, oid: 1 });
    m.prisma.chat.count.mockResolvedValue(1);

    const chat = await run(1, () => m.service.start());

    expect(m.datasourceService.findOne).not.toHaveBeenCalled();
    expect(m.prisma.chatRecord.create).not.toHaveBeenCalled();
    expect(chat.records).toEqual([]);
    expect(chat.datasource).toBeNull();
  });

  it('findAll is oid-scoped and sorts by the newest record time', async () => {
    const m = makeService();
    const ts = (s: string) => new Date(s);
    m.prisma.chat.findMany.mockResolvedValue([
      { id: 1, createdAt: ts('2026-01-01'), records: [] },
      {
        id: 2,
        createdAt: ts('2026-01-02'),
        records: [{ createdAt: ts('2026-03-01') }],
      },
      {
        id: 3,
        createdAt: ts('2026-02-01'),
        records: [{ createdAt: ts('2026-02-15') }],
      },
    ]);

    const res = await run(1, () => m.service.findAll());

    // e58d1822: fetch-all (no SQL orderBy) then JS-sort by coalesce(newest
    // record time, chat create_time) desc.
    expect(m.prisma.chat.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          oid: 1,
          OR: [{ createBy: 1 }, { createBy: null }],
        },
        include: expect.objectContaining({
          records: {
            select: { createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        }),
      }),
    );
    expect(res.map((c: { id: number }) => c.id)).toEqual([2, 3, 1]);
  });

  it('findOne 404s on a wrong oid', async () => {
    const m = makeService();
    m.prisma.chat.findFirst.mockResolvedValue(null);

    await expect(run(2, () => m.service.findOne(1))).rejects.toThrow(
      NotFoundException,
    );
    expect(m.prisma.chat.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 1,
          oid: 2,
          OR: [{ createBy: 1 }, { createBy: null }],
        },
      }),
    );
  });

  it('getWithData includes each record logs (excluding recommend-questions)', async () => {
    const m = makeService();
    m.prisma.chat.findFirst.mockResolvedValue({ id: 1 });

    await run(1, () => m.service.getWithData(1));

    expect(m.prisma.chat.findFirst).toHaveBeenCalledWith({
      where: {
        id: 1,
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
      include: {
        datasource: { include: { tables: { include: { fields: true } } } },
        records: {
          orderBy: { createdAt: 'asc' },
          include: {
            logs: {
              where: { operate: { not: 'GENERATE_RECOMMENDED_QUESTIONS' } },
            },
          },
        },
      },
    });
  });

  it('rename updates the title', async () => {
    const m = makeService();
    m.prisma.chat.findFirst.mockResolvedValue({ id: 1, oid: 1, title: 'old' });
    m.prisma.chat.update.mockResolvedValue({ id: 1, title: 'new' });

    const chat = await run(1, () => m.service.rename(1, 'new'));

    expect(chat.title).toBe('new');
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { title: 'new' },
    });
  });

  it('remove deletes the chat', async () => {
    const m = makeService();
    m.prisma.chat.findFirst.mockResolvedValue({ id: 1, oid: 1 });
    m.prisma.chat.delete.mockResolvedValue({ id: 1 });

    const res = await run(1, () => m.service.remove(1));

    expect(res).toEqual({ success: true });
    expect(m.prisma.chat.delete).toHaveBeenCalledWith({ where: { id: 1 } });
  });
});

describe('ChatService CRUD + record-read error branches', () => {
  it.each([
    ['findOne', (s: ChatService) => s.findOne(1)],
    ['getWithData', (s: ChatService) => s.getWithData(1)],
    ['rename', (s: ChatService) => s.rename(1, 't')],
    ['renameBrief', (s: ChatService) => s.renameBrief(1, 'b')],
    ['remove', (s: ChatService) => s.remove(1)],
    ['getRecommendQuestions', (s: ChatService) => s.getRecommendQuestions(1)],
  ])('%s 404s on a missing chat', async (_name, call) => {
    const m = makeService();
    m.prisma.chat.findFirst.mockResolvedValue(null);
    await expect(run(1, () => call(m.service))).rejects.toThrow(
      NotFoundException,
    );
  });

  it('renameBrief updates both title and brief together', async () => {
    const m = makeService();
    m.prisma.chat.findFirst.mockResolvedValue({ id: 1, oid: 1 });
    m.prisma.chat.update.mockResolvedValue({ id: 1 });

    await run(1, () => m.service.renameBrief(1, '销售看板'));

    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { title: '销售看板', brief: '销售看板' },
    });
  });

  it.each([
    ['getRecordData', (s: ChatService) => s.getRecordData(1, 9)],
    ['getRecordDataLive', (s: ChatService) => s.getRecordDataLive(1, 9)],
    ['getPredictData', (s: ChatService) => s.getPredictData(1, 9)],
    ['getRecordLogs', (s: ChatService) => s.getRecordLogs(1, 9)],
    ['getRecordUsage', (s: ChatService) => s.getRecordUsage(1, 9)],
    ['getRecordLogHistory', (s: ChatService) => s.getRecordLogHistory(9)],
    ['exportRecordExcel', (s: ChatService) => s.exportRecordExcel(1, 9)],
  ])('%s 404s on a missing record', async (_name, call) => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(run(1, () => call(m.service))).rejects.toThrow(
      NotFoundException,
    );
  });

  it('getRecordData returns the empty shape when no result was persisted', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({ sqlExecResult: null }),
    );

    const data = await run(1, () => m.service.getRecordData(1, 100));

    expect(data).toEqual({ fields: [], fields_info: null, data: [] });
  });

  it('getRecordDataLive 400s when the chat has no datasource', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: null,
    });
    await expect(
      run(1, () => m.service.getRecordDataLive(1, 100)),
    ).rejects.toThrow(BadRequestException);
  });

  it('getRecordChartData returns raw rows + truncation flag + chartType', async () => {
    const m = makeService();
    // config.get returns undefined → limitRows falls back to the 500 default.
    m.config.get.mockImplementation(() => undefined);
    const rows = Array.from({ length: 500 }, (_, i) => [i]);
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({
        sqlExecResult: { columns: ['n'], rows },
        chartType: 'bar',
      }),
    );

    const shape = await run(1, () => m.service.getRecordChartData(1, 100));

    expect(shape).toEqual({
      columns: ['n'],
      rows,
      truncated: true, // rows.length 500 >= limitRows 500
      chartType: 'bar',
    });
  });

  it('getRecordChartData degrades to empty rows with truncated=false', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({ sqlExecResult: null, chartType: null }),
    );

    const shape = await run(1, () => m.service.getRecordChartData(1, 100));

    expect(shape).toEqual({
      columns: [],
      rows: [],
      truncated: false,
      chartType: null,
    });
  });

  it('getPredictData coerces a corrupt stored payload to []', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({ predictData: 'not-a-list' }),
    );
    const data = await run(1, () => m.service.getPredictData(1, 100));
    expect(data).toEqual([]);
  });

  it('findChatIdByRecord resolves the chat id (and 404s when missing)', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue({ chatId: 7 });

    const chatId = await run(1, () => m.service.findChatIdByRecord(100));
    expect(chatId).toBe(7);
    expect(m.prisma.chatRecord.findFirst).toHaveBeenCalledWith({
      where: {
        id: 100,
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
      select: { chatId: true },
    });

    m.prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => m.service.findChatIdByRecord(999)),
    ).rejects.toThrow(NotFoundException);
  });

  it('exportRecordExcel falls back to the latest record when rid is omitted', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());

    const buf = await run(1, () => m.service.exportRecordExcel(1));

    expect(m.prisma.chatRecord.findFirst).toHaveBeenCalledWith({
      where: {
        chatId: 1,
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(Buffer.isBuffer(buf)).toBe(true);
  });

  it('getRecentQuestions filters by datasource and skips null questions', async () => {
    const m = makeService();
    m.prisma.chatRecord.findMany.mockResolvedValue([
      { question: null },
      { question: 'q1' },
      { question: 'q1' },
    ]);

    const res = await run(1, () => m.service.getRecentQuestions(3));

    expect(m.prisma.chatRecord.findMany).toHaveBeenCalledWith({
      where: {
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
        chat: { datasourceId: 3 },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { question: true },
    });
    expect(res).toEqual({ questions: ['q1'] });
  });

  it('getRecommendQuestions returns empty lists for a datasource-less chat', async () => {
    const m = makeService();
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: null,
      recommendedQuestion: null,
    });

    const res = await run(1, () => m.service.getRecommendQuestions(1));

    expect(res).toEqual({ questions: [], recommended: [] });
    expect(m.prisma.dsRecommendedProblem.findMany).not.toHaveBeenCalled();
  });
});

describe('ChatService helpers (ALS guards, history rounds, chat cap, keyword sentinels)', () => {
  it('throws UnauthorizedException when no request context carries the oid', async () => {
    const m = makeService();
    await expect(m.service.findAll()).rejects.toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when the context user has no id', async () => {
    const m = makeService();
    await expect(
      requestContextStorage.run(
        { user: { account: 'noid', oid: 1, language: 'zh-CN' } } as never,
        () => m.service.findOne(1),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('falls back to English when the profile language is absent', async () => {
    const m = makeService();
    happyMocks(m);
    // Kana is neither zh nor en → detectLang falls back to the profile
    // language, which is missing here → 'en'.
    await requestContextStorage.run(
      { user: { id: 1, account: 'tester', oid: 1 } } as never,
      () => collect(m.service.runPipeline(1, 'こんにちは')),
    );

    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'en' }),
    );
  });

  it('history rounds replay clarify answers and every sqlAnswer/brief/sql fallback', async () => {
    const m = makeService();
    happyMocks(m);
    // historyRounds falls back to 3 when the config value is missing.
    m.config.get.mockImplementation((key: string) =>
      key === 'chat.historyRoundCount' ? undefined : 20,
    );
    m.prisma.chatRecord.findMany.mockResolvedValue([
      // sql fallback (sqlAnswer + brief both null) + plain question round
      {
        question: 'q1',
        sqlAnswer: null,
        brief: null,
        sql: 'SELECT 1',
        clarifyAnswer: null,
      },
      // brief fallback + picked table names (mixed with junk) + legacy text
      {
        question: 'q2',
        sqlAnswer: null,
        brief: 'b2',
        sql: null,
        clarifyAnswer: { table_names: ['users', 9, null], text: 't2' },
      },
      // no answer at all (all null) + a string clarifyAnswer (corrupt)
      {
        question: 'q3',
        sqlAnswer: null,
        brief: null,
        sql: null,
        clarifyAnswer: 'corrupt',
      },
      // sqlAnswer primary + multi-round texts with junk entries
      {
        question: 'q4',
        sqlAnswer: 'a4',
        brief: null,
        sql: null,
        clarifyAnswer: { texts: [42, '   ', 'ok4'] },
      },
      // array clarifyAnswer (corrupt) → plain question
      {
        question: 'q5',
        sqlAnswer: null,
        brief: null,
        sql: null,
        clarifyAnswer: [],
      },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls.at(
      -1,
    )![0] as {
      history: Array<{ role: string; content: string }>;
    };
    // The loader treats the (desc-ordered) mock rows as newest-first and
    // replays them chronologically reversed.
    expect(sqlCtx.history).toEqual([
      { role: 'user', content: 'q5' },
      { role: 'user', content: 'q4（ok4）' },
      { role: 'assistant', content: 'a4' },
      { role: 'user', content: 'q3' },
      { role: 'user', content: 'q2（涉及表：users；t2）' },
      { role: 'assistant', content: 'b2' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'SELECT 1' },
    ]);
  });

  it('historyRounds reads the registered chat.historyRoundCount key', async () => {
    const m = makeService();
    happyMocks(m);
    // Mirror the real ConfigService: only the key registered in
    // configuration.ts resolves; the unregistered 'chat.historyRounds' is
    // undefined (that mismatch used to pin the loader to the fallback 3).
    m.config.get.mockImplementation((key: string) =>
      key === 'chat.historyRoundCount' ? 7 : undefined,
    );
    m.prisma.chatRecord.findMany.mockResolvedValue([]);

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    expect(m.prisma.chatRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 7 }),
    );
  });

  it('historyRounds falls back to 3 rounds when the config value is missing', async () => {
    const m = makeService();
    happyMocks(m);
    // Only the keys the real ConfigService knows resolve.
    m.config.get.mockImplementation((key: string) => {
      if (key === 'chat.chatLimit') return 20;
      if (key === 'chat.limitRows') return 500;
      return undefined;
    });
    m.prisma.chatRecord.findMany.mockResolvedValue([]);

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    expect(m.prisma.chatRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 3 }),
    );
  });

  it('maintainChatLimit deletes the oldest surplus chats over the cap', async () => {
    const m = makeService();
    m.datasourceService.findOne.mockResolvedValue({ id: 1, type: 'sqlite' });
    m.prisma.chat.create.mockResolvedValue({ id: 5, oid: 1 });
    m.prisma.chatRecord.create.mockResolvedValue({ id: 51 });
    // No saved chat.chatLimit row → default 20; 21 chats → 1 surplus.
    m.config.get.mockImplementation(() => undefined);
    m.prisma.chat.count.mockResolvedValue(21);
    const ts = (d: string) => new Date(d);
    m.prisma.chat.findMany.mockResolvedValue([
      // created first but active last → survives
      {
        id: 98,
        createdAt: ts('2026-01-01'),
        records: [{ createdAt: ts('2026-03-01') }],
      },
      // created later but idle since → evicted
      {
        id: 99,
        createdAt: ts('2026-02-01'),
        records: [{ createdAt: ts('2026-02-10') }],
      },
    ]);

    await run(1, () => m.service.start());

    // Evicted by last activity (newest record createdAt — findAll's key),
    // not by Chat.updatedAt (only moves on chat.update) or creation order.
    expect(m.prisma.chat.findMany).toHaveBeenCalledWith({
      where: { oid: 1, createBy: 1, origin: 0 },
      select: {
        id: true,
        createdAt: true,
        records: {
          select: { createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });
    expect(m.prisma.chat.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [99] } },
    });
  });

  it('maintainChatLimit is scoped per origin: an MCP chat never evicts the creator page chats', async () => {
    // MCP integrations run as their creator (a workspace admin) and pass
    // origin 1; counting every origin would let agent traffic delete that
    // admin's own conversations from the web UI.
    const m = makeService();
    m.datasourceService.findOne.mockResolvedValue({ id: 1, type: 'sqlite' });
    m.prisma.chat.create.mockResolvedValue({ id: 5, oid: 1 });
    m.prisma.chatRecord.create.mockResolvedValue({ id: 51 });
    m.config.get.mockImplementation(() => undefined);
    m.prisma.chat.count.mockResolvedValue(21);
    m.prisma.chat.findMany.mockResolvedValue([
      { id: 99, createdAt: new Date('2026-01-01'), records: [] },
    ]);

    await run(1, () => m.service.start({ origin: 1 }));

    expect(m.prisma.chat.count).toHaveBeenCalledWith({
      where: { oid: 1, createBy: 1, origin: 1 },
    });
    expect(m.prisma.chat.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { oid: 1, createBy: 1, origin: 1 } }),
    );
  });

  it('maintainChatLimit skips the delete when the surplus query comes back empty', async () => {
    const m = makeService();
    m.prisma.chat.create.mockResolvedValue({ id: 5, oid: 1 });
    m.prisma.chat.count.mockResolvedValue(3); // > limit 2
    m.prisma.chat.findMany.mockResolvedValue([]);
    m.config.get.mockImplementation((key: string) =>
      key === 'chat.chatLimit' ? 2 : undefined,
    );

    await run(1, () => m.service.start());

    expect(m.prisma.chat.deleteMany).not.toHaveBeenCalled();
  });

  it('keyword extraction returns null for the ERROR:NOT_DATA_QUERY sentinel', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.extractKeywords.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'content', delta: 'ERROR:NOT_DATA_QUERY:闲聊' },
      ]),
    );

    await run(1, () => collect(m.service.runPipeline(1, '你好呀')));

    // The sentinel is not a rejection: recall runs with the raw question and
    // nothing is persisted.
    expect(m.semanticService.expandKeywordsByAliases).not.toHaveBeenCalled();
    expect(m.datasourceService.recallTables).toHaveBeenCalledWith(
      1,
      '你好呀',
      expect.objectContaining({ keywords: null }),
    );
    expect(
      m.prisma.chatRecord.update.mock.calls.some(
        (c) =>
          (c[0] as { data: Record<string, unknown> }).data.extractedKeywords !==
          undefined,
      ),
    ).toBe(false);
  });

  it('keyword extraction with no content delta degrades to raw-question recall', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.extractKeywords.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'reasoning', delta: 'thinking only' }]),
    );

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    expect(m.datasourceService.recallTables).toHaveBeenCalledWith(
      1,
      '查询',
      expect.objectContaining({ keywords: null }),
    );
  });

  it('keyword extraction renders non-Error failures via String() in the warn', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.extractKeywords.mockImplementation(() => {
      // deliberate non-Error throw: exercises the String(e) arm
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'raw kw boom';
    });
    const warn = jest
      .spyOn(
        (m.service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
    expect(warn).toHaveBeenCalledWith(
      'keyword extraction failed, recalling with the raw question: raw kw boom',
    );
    warn.mockRestore();
  });

  it('findOne returns the loaded chat on the happy path', async () => {
    const m = makeService();
    const chat = { id: 1, oid: 1, title: 't' };
    m.prisma.chat.findFirst.mockResolvedValue(chat);

    const found = await run(1, () => m.service.findOne(1));

    expect(found).toBe(chat);
    expect(m.prisma.chat.findFirst).toHaveBeenCalledWith({
      where: {
        id: 1,
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
      include: {
        datasource: { include: { tables: { include: { fields: true } } } },
        records: { orderBy: { createdAt: 'asc' } },
      },
    });
  });
});

describe('ChatService mid-stream generator failures + fire-and-forget catches', () => {
  it('runAnalysis contains a generator crash: log errored + error frame + analysis_finish', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.generatorService.generateAnalysis.mockImplementation(() => {
      throw new Error('analysis LLM down');
    });

    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));

    expect(types(events)).toBe('id,info,error,analysis_finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'analysis LLM down',
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          endedAt: expect.any(Date),
        }),
      }),
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: 'analysis LLM down' },
    });
  });

  it('runPredict contains a generator crash: log errored + predict-failed + finish', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.generatorService.generatePredict.mockImplementation(() => {
      throw new Error('predict LLM down');
    });

    const events = await run(1, () => collect(m.service.runPredict(1, 100)));

    expect(types(events)).toBe('id,info,error,predict-failed,predict_finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'predict LLM down',
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          endedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('a filter-generator crash errors under the GENERATE_SQL_WITH_PERMISSIONS tag', async () => {
    const m = makeService();
    happyMocks(m);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    m.generatorService.generateFilter.mockImplementation(() => {
      throw new Error('filter LLM down');
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'filter LLM down',
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL_WITH_PERMISSIONS',
        }),
      }),
    );
  });

  it('a chart-generator crash errors the chart log and fails the record', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.generateChart.mockImplementation(() => {
      throw new Error('chart LLM down');
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toContain('error');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'chart LLM down',
    );
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ operate: 'GENERATE_CHART' }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          endedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('the runCore finish audit failure only warns', async () => {
    const m = makeService();
    happyMocks(m);
    m.audit.record.mockRejectedValue(new Error('audit down'));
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
    expect(warn).toHaveBeenCalledWith('audit failed: audit down');
    warn.mockRestore();
  });

  it('a non-quota guess-warmer crash is rethrown into the void-catch warn', async () => {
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
    m.generatorService.generateGuessQuestion.mockImplementation(() => {
      throw new Error('guess LLM down');
    });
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
    await flush();

    // The main turn is unaffected; the warmer's crash only logs.
    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
    expect(warn).toHaveBeenCalledWith('guess failed: guess LLM down');
    warn.mockRestore();
  });

  it('re-offers a surviving prior-round candidate in the clarify options', async () => {
    const m = makeService();
    happyMocks(m);
    // Multi-round clarify: the record already paused once (round 1) but the
    // budget (max_rounds 2) still has room, so the gate may ask again.
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'clarify.max_rounds', value: '2' },
    ]);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      ...pendingClarifyRecord(1),
      clarify: {
        round: 1,
        max_select: 3,
        // payments (4) is checked and outside this run's recall pool → it
        // survives into the option list; ghost (77) does not exist.
        candidates: [
          { table_id: 4, table_name: 'payments', comment: '' },
          { table_id: 77, table_name: 'ghost', comment: '' },
        ],
      },
    });
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [],
      tables: [
        { id: 1, tableName: 'users', checked: true, fields: [] },
        { id: 2, tableName: 'orders', checked: true, fields: [] },
        { id: 3, tableName: 'products', checked: true, fields: [] },
        { id: 4, tableName: 'payments', checked: true, fields: [] },
      ],
    });
    // Recall narrows to 3 candidates; nothing explicitly mentioned → the gate
    // fires and the offered pool = recall + prior round's payments.
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
      { id: 2, tableName: 'orders', checked: true },
      { id: 3, tableName: 'products', checked: true },
    ]);

    const events = await run(1, () =>
      collect(
        m.service.resumeClarified(100, { text: '统计一下数量', round: 1 }),
      ),
    );

    const clarify = events.find((e) => e.type === 'clarify');
    expect(clarify).toBeDefined();
    const names = clarify!.data.candidates.map(
      (c: { table_name: string }) => c.table_name,
    );
    expect(names).toEqual(['users', 'orders', 'products', 'payments']);
  });
});

// The remaining arms: unknown LLM event types falling through the dispatch
// chains, non-Error rejections rendered via String() in the fire-and-forget
// catches, and a few helper fallbacks (findAll limit, recent-question cap,
// history extras absent, metric force-stuff with nothing to add).
describe('ChatService remaining dispatch/catch arms', () => {
  const bogus = { type: 'bogus' } as unknown as LlmGenEvent;

  it('ignores unknown generator event types in the select-datasource loop', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: null,
      engineType: null,
      title: '新对话',
      origin: 0,
      recommendedQuestion: ['已缓存推荐'],
    });
    m.datasourceService.findAll.mockResolvedValue([
      { id: 2, name: 'ds2', description: null, type: 'sqlite' },
    ]);
    m.aiQuestionService.buildForSelectDatasource.mockReturnValue({});
    m.generatorService.selectDatasource.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        bogus,
        { type: 'result', data: { datasourceId: 2 } },
      ]),
    );
    m.datasourceService.findOne.mockResolvedValue({
      id: 2,
      name: 'ds2',
      type: 'sqlite',
      tables: [{ id: 5, tableName: 'orders', checked: true, fields: [] }],
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询订单')),
    );

    // The unknown event is skipped silently; the run still completes.
    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
  });

  it('ignores unknown event types in the analysis and predict loops', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
    m.generatorService.generateAnalysis.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        bogus,
        { type: 'result', data: { analysis: '分析' } },
      ]),
    );
    m.generatorService.generatePredict.mockReturnValue(
      asyncFrom<LlmGenEvent>([bogus, { type: 'result', data: null }]),
    );

    const analysis = await run(1, () => collect(m.service.runAnalysis(1, 100)));
    expect(types(analysis)).toContain('analysis_finish');

    const predict = await run(1, () => collect(m.service.runPredict(1, 100)));
    expect(types(predict)).toContain('predict_finish');
  });

  it('ignores unknown event types in the sql, chart and keyword loops', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.extractKeywords.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        bogus,
        {
          type: 'usage',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        },
        { type: 'content', delta: '用户' },
      ]),
    );
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        bogus,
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
    m.generatorService.generateChart.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        bogus,
        { type: 'result', data: { chartType: 'bar', config: {} } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
  });

  it('ignores unknown event types in the recommend + guess loops', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: 'q',
    });
    m.generatorService.generateGuessQuestion.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        bogus,
        { type: 'result', data: { questions: ['q1'] } },
      ]),
    );
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '新对话',
      origin: 0,
      recommendedQuestion: null,
    });

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );
    expect(types(events)).toBe('recommended_question,finish');

    // The warmer (same generator) also drains the bogus event unharmed.
    await run(1, () => collect(m.service.runPipeline(1, '查询')));
    await flush();
    await flush();
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { recommendedQuestion: ['q1'] },
    });
  });

  it('renders non-Error audit/metric/charge rejections via String() in warns', async () => {
    // runCore finish audit
    const m1 = makeService();
    happyMocks(m1);
    m1.audit.record.mockRejectedValue('raw audit boom');
    const warn1 = jest
      .spyOn(
        (m1.service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    await run(1, () => collect(m1.service.runPipeline(1, '查询')));
    await flush();
    expect(warn1).toHaveBeenCalledWith('audit failed: raw audit boom');
    warn1.mockRestore();

    // metric dictionary
    const m2 = makeService();
    happyMocks(m2);
    m2.metricService.matchDefinitions.mockRejectedValue('raw metric boom');
    const warn2 = jest
      .spyOn(
        (m2.service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    await run(2, () => collect(m2.service.runPipeline(1, '查询')));
    expect(warn2).toHaveBeenCalledWith(
      'metric definitions skipped: raw metric boom',
    );
    warn2.mockRestore();

    // quota output charge
    const m3 = makeService();
    happyMocks(m3);
    m3.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    m3.quota.chargeChars.mockRejectedValue('raw charge boom');
    const warn3 = jest
      .spyOn(
        (m3.service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    await run(1, () => collect(m3.service.runPipeline(1, '查询')));
    await flush();
    expect(warn3).toHaveBeenCalledWith(
      'quota output charge failed: raw charge boom',
    );
    warn3.mockRestore();

    // guess warmer
    const m4 = makeService();
    happyMocks(m4);
    m4.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '新对话',
      origin: 0,
      recommendedQuestion: null,
    });
    m4.generatorService.generateGuessQuestion.mockImplementation(() => {
      // deliberate non-Error throw: exercises the String(e) arm
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'raw guess boom';
    });
    const warn4 = jest
      .spyOn(
        (m4.service as unknown as { logger: { warn: jest.Mock } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    await run(1, () => collect(m4.service.runPipeline(1, '查询')));
    await flush();
    await flush();
    expect(warn4).toHaveBeenCalledWith('guess failed: raw guess boom');
    warn4.mockRestore();

    // analysis + predict audits
    for (const generator of ['generateAnalysis', 'generatePredict'] as const) {
      const m = makeService();
      happyMocks(m);
      m.prisma.chatRecord.findFirst.mockResolvedValue(sourceRecord());
      m.audit.record.mockRejectedValue('raw audit boom');
      const warn = jest
        .spyOn(
          (m.service as unknown as { logger: { warn: jest.Mock } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      const events =
        generator === 'generateAnalysis'
          ? await run(1, () => collect(m.service.runAnalysis(1, 100)))
          : await run(1, () => collect(m.service.runPredict(1, 100)));
      await flush();
      expect(types(events)).not.toContain('error');
      expect(warn).toHaveBeenCalledWith('audit failed: raw audit boom');
      warn.mockRestore();
    }
  });

  it('skips metric force-stuff when recall degraded or nothing new is atomic', async () => {
    // Recall degraded (tableIds undefined): the metric text is injected but
    // the force-stuff block is skipped entirely.
    const m1 = makeService();
    happyMocks(m1);
    m1.datasourceService.recallTables.mockResolvedValue([]);
    m1.metricService.matchDefinitions.mockResolvedValue({
      text: '<metric_definitions>口径</metric_definitions>',
      atomicTableNames: ['users'],
      matched: 1,
    });
    await run(1, () => collect(m1.service.runPipeline(1, '查订单量')));
    const ctx1 = m1.aiQuestionService.buildSqlContext.mock.calls.at(-1)![0] as {
      tableIds?: number[];
      metrics?: string;
    };
    expect(ctx1.metrics).toBe('<metric_definitions>口径</metric_definitions>');
    expect(ctx1.tableIds).toBeUndefined();

    // Recall hit users and the metric's only atomic table is already stuffed
    // → extraIds is empty → tableIds unchanged.
    const m2 = makeService();
    happyMocks(m2);
    m2.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
    ]);
    m2.metricService.matchDefinitions.mockResolvedValue({
      text: '<metric_definitions>口径</metric_definitions>',
      atomicTableNames: ['users'],
      matched: 1,
    });
    await run(1, () => collect(m2.service.runPipeline(1, '查订单量')));
    const ctx2 = m2.aiQuestionService.buildSqlContext.mock.calls.at(-1)![0] as {
      tableIds?: number[];
    };
    expect(ctx2.tableIds).toEqual([1]);
  });

  it('skips naming injection when naming is disabled but metrics stay on', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'naming.enabled', value: 'false' },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查订单')));

    expect(m.metricService.matchDefinitions).toHaveBeenCalled();
    expect(m.standardService.namingTemplateFor).not.toHaveBeenCalled();
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ namingRules: '' }),
    );
  });

  it('uses the default filter failure message when the re-gen gives none', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    m.generatorService.generateFilter.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'result', data: { success: false } }]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '行权限过滤条件生成失败',
    );
  });

  it('renders a bare candidate_tables line for options with no meaning/comment', async () => {
    const m = makeService();
    happyMocks(m);
    // Rule 2 only engages below the recall width — pin the cap to 1 (2 > 1).
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'semantic.max_tables', value: '1' },
    ]);
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [],
      tables: [
        {
          id: 1,
          tableName: 'users',
          tableComment: '用户表',
          customComment: null,
          checked: true,
          fields: [],
        },
        // No comments at all → the rendered line is just `- orders`.
        {
          id: 2,
          tableName: 'orders',
          tableComment: null,
          customComment: null,
          checked: true,
          fields: [],
        },
      ],
    });
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
      { id: 2, tableName: 'orders', checked: true },
    ]);
    // Semantics cover only users → rule 2 narrows the schema to [1]; orders
    // stays out of the stuffed set and is offered as a candidate.
    m.semanticService.effectiveAnnotations.mockResolvedValue({
      tableMeanings: { users: '用户主表' },
      fieldNotes: {},
    });
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: false,
            needClarify: true,
            reason: '需要订单',
            sql: '',
            tables: ['orders'],
            chartType: '',
            brief: '',
          },
        },
      ]),
    );

    await run(1, () => collect(m.service.runPipeline(1, '统计一下整体情况')));

    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls[0][0] as {
      tableIds?: number[];
      candidateTables?: string;
    };
    expect(sqlCtx.tableIds).toEqual([1]);
    expect(sqlCtx.candidateTables).toBe('- orders');
  });

  it('thread a null chat origin through regenerate and resume into runCore', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '用户查询',
      origin: null,
      recommendedQuestion: ['已缓存推荐'],
    });
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 50,
      chatId: 1,
      question: '查询所有用户',
    });

    const events = await run(1, () => collect(m.service.regenerate(1, 50)));
    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
  });

  it('resumes with a null-origin chat through runCore', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '新对话',
      origin: null,
      recommendedQuestion: ['已缓存推荐'],
    });

    const events = await run(1, () =>
      collect(m.service.resumeClarified(100, { skip: true, round: 1 })),
    );
    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
  });

  it('findAll honors an explicit limit argument', async () => {
    const m = makeService();
    const ts = (s: string) => new Date(s);
    m.prisma.chat.findMany.mockResolvedValue([
      { id: 1, createdAt: ts('2026-01-03'), records: undefined },
      {
        id: 2,
        createdAt: ts('2026-01-02'),
        records: [{ createdAt: ts('2026-01-05') }],
      },
      { id: 3, createdAt: ts('2026-01-04'), records: [] },
    ]);

    const res = await run(1, () => m.service.findAll(2));

    // records undefined coalesces to the chat's own createdAt; the explicit
    // limit caps the result.
    expect(res.map((c: { id: number }) => c.id)).toEqual([2, 3]);
  });

  it('caps recent questions at 20 and stops scanning', async () => {
    const m = makeService();
    m.prisma.chatRecord.findMany.mockResolvedValue(
      Array.from({ length: 25 }, (_, i) => ({ question: `q${i}` })),
    );

    const res = await run(1, () => m.service.getRecentQuestions());

    expect(res.questions).toHaveLength(20);
    expect(res.questions[0]).toBe('q0');
    expect(res.questions.at(-1)).toBe('q19');
  });

  it('findAll falls back to the default cap when the config value is absent', async () => {
    const m = makeService();
    m.config.get.mockImplementation(() => undefined);
    m.prisma.chat.findMany.mockResolvedValue(
      Array.from({ length: 22 }, (_, i) => ({
        id: i + 1,
        createdAt: new Date(2026, 0, i + 1),
        records: [],
      })),
    );

    const res = await run(1, () => m.service.findAll());

    // No explicit limit + no config row → hardcoded default 20.
    expect(res).toHaveLength(20);
  });

  it('history extras collapse to the plain question when the answer is skip-only', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findMany.mockResolvedValue([
      {
        question: 'q6',
        sqlAnswer: 'a6',
        brief: null,
        sql: null,
        // A valid clarify answer OBJECT with no table names and no texts.
        clarifyAnswer: { skip: true },
      },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls.at(
      -1,
    )![0] as {
      history: Array<{ role: string; content: string }>;
    };
    expect(sqlCtx.history).toEqual([
      { role: 'user', content: 'q6' },
      { role: 'assistant', content: 'a6' },
    ]);
  });
});
