// ChatService spec — pipeline entry and core flow: runPipeline /
// regenerate from question to answer, select_datasource, reply language.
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
import { OperationModule, OperationType } from '../audit/operation.enum';
import {
  happyMocks,
  makeService,
  pendingClarifyRecord,
  retryRounds,
  sourceRecord,
  types,
} from '../testing/chat-service-harness';

describe('ChatService pipeline (runPipeline / regenerate)', () => {
  // --- 3fd6fa86 keyword-extraction pre-step wiring -------------------------
  it('extracts keywords → expands via semantic aliases → persists → recalls with them', async () => {
    const m = makeService();
    happyMocks(m);
    m.semanticService.expandKeywordsByAliases.mockResolvedValue(
      '用户,订单,会员',
    );

    await run(1, () => collect(m.service.runPipeline(1, '查询所有用户')));

    // extraction logged + keywords persisted on the record
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ operate: 'EXTRACT_KEYWORDS' }),
      }),
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        extractedKeywords: '用户,订单',
        expandedKeywords: '用户,订单,会员',
      },
    });
    // expansion ran for the question's datasource
    expect(m.semanticService.expandKeywordsByAliases).toHaveBeenCalledWith(
      '用户,订单',
      1,
    );
    // the fused recall received the EXPANDED keywords + a config snapshot
    expect(m.datasourceService.recallTables).toHaveBeenCalledWith(
      1,
      '查询所有用户',
      expect.objectContaining({ keywords: '用户,订单,会员' }),
    );
  });

  it('EMPTY extraction degrades to raw-question recall (no persistence)', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.extractKeywords.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] },
        { type: 'content', delta: 'EMPTY' },
        { type: 'result', data: { keywords: 'EMPTY' } },
      ]),
    );

    await run(1, () => collect(m.service.runPipeline(1, '查询所有用户')));

    expect(m.semanticService.expandKeywordsByAliases).not.toHaveBeenCalled();
    expect(m.datasourceService.recallTables).toHaveBeenCalledWith(
      1,
      '查询所有用户',
      expect.objectContaining({ keywords: null }),
    );
  });

  it('a keyword-extraction failure never breaks the pipeline', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.extractKeywords.mockImplementation(() => {
      throw new Error('LLM down');
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询所有用户')),
    );
    // the turn still completes end-to-end
    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
    expect(m.datasourceService.recallTables).toHaveBeenCalledWith(
      1,
      '查询所有用户',
      expect.objectContaining({ keywords: null }),
    );
  });

  it('keyword extraction always runs — a stale keyword_enabled row cannot switch it off', async () => {
    const m = makeService();
    happyMocks(m);
    // The parameter no longer exists; a leftover row (saved before the
    // migration removed the key) must be ignored, not honoured.
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'embedding.keyword_enabled', value: 'false' },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查询所有用户')));

    expect(m.generatorService.extractKeywords).toHaveBeenCalledTimes(1);
    expect(m.datasourceService.recallTables).toHaveBeenCalledWith(
      1,
      '查询所有用户',
      expect.objectContaining({ keywords: '用户,订单' }),
    );
  });

  it('semantic.enabled=false persists the raw keywords without alias expansion', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'semantic.enabled', value: 'false' },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查询所有用户')));

    expect(m.semanticService.expandKeywordsByAliases).not.toHaveBeenCalled();
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        extractedKeywords: '用户,订单',
        expandedKeywords: '用户,订单',
      },
    });
  });

  it('runs the full closed-loop pipeline (chat with datasource)', async () => {
    const m = makeService();
    happyMocks(m);
    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询所有用户')),
    );

    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,sql,brief,info,sql-data,info,chart-result,chart,finish',
    );
    // The live `chart` frame carries the chart object as a JSON string
    // (same shape as record.chart) — the frontend JSON.parse()s it directly.
    expect(events.find((e) => e.type === 'chart')!.data).toEqual({
      content: JSON.stringify({
        type: 'bar',
        title: '',
        axis: {
          x: { name: 'id', value: 'id' },
          y: [{ name: 'name', value: 'name' }],
        },
      }),
    });
    // record created up-front (exact — impl passes only chatId/oid/question)
    expect(m.prisma.chatRecord.create).toHaveBeenCalledWith({
      data: { chatId: 1, oid: 1, createBy: 1, question: '查询所有用户' },
    });
    // sql + brief persisted
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        sql: 'SELECT * FROM users',
        sqlAnswer: '查询用户列表',
        brief: '查询用户列表',
        chartType: 'bar',
      },
    });
    // exec result persisted (sqlExecResult + data both carry the query result)
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        sqlExecResult: { columns: ['id', 'name'], rows: [[1, '张三']] },
        data: { columns: ['id', 'name'], rows: [[1, '张三']] },
      },
    });
    // chart persisted as a chart object (the shape the Vue frontend
    // parses from record.chart / the SSE chart event)
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        chart: {
          type: 'bar',
          title: '',
          axis: {
            x: { name: 'id', value: 'id' },
            y: [{ name: 'name', value: 'name' }],
          },
        },
        chartType: 'bar',
        chartAnswer: '{"xField":"id","yField":"name"}',
      },
    });
    // finish (success → error cleared)
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: null },
    });
    // Two-phase lifecycle: start INSERT (operate + error:false +
    // startedAt, NO reasoning/endedAt) then end UPDATE (reasoning + endedAt).
    // +1 EXTRACT_KEYWORDS pre-step row, +1 EXECUTE_SQL data-query row (local).
    expect(m.prisma.chatLog.create).toHaveBeenCalledTimes(4);
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          chatRecordId: 100,
          operate: 'EXECUTE_SQL',
          error: false,
          localOperation: true,
        }),
      }),
    );
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          chatRecordId: 100,
          operate: 'GENERATE_SQL',
          error: false,
          localOperation: false,
        }),
      }),
    );
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          chatRecordId: 100,
          operate: 'GENERATE_CHART',
          error: false,
          localOperation: false,
        }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledTimes(4);
    // sql endLog carries the operate override (GENERATE_SQL — no filter ran
    // on the admin happy path) + the accumulated reasoning + endedAt.
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          reasoningContent: 'thinking',
          operate: 'GENERATE_SQL',
          endedAt: expect.any(Date),
        }),
      }),
    );
    // chart endLog has no operate override (chart step never changes tag).
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          reasoningContent: 'charting',
          endedAt: expect.any(Date),
        }),
      }),
    );
    // engine bound onto the chat (engineType was null)
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { datasourceId: 1, engineType: 'SQLite' },
    });
    // title adopted from brief (still default "新对话")
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { title: '查询用户列表', brief: '查询用户列表' },
    });
    // audit (fire-and-forget, success)
    expect(m.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        module: OperationModule.CHAT,
        type: OperationType.CREATE,
        status: 'success',
      }),
    );
    // sql-data payload (no inline columns/rows — frontend GETs the data)
    expect(events.find((e) => e.type === 'sql-data')!.data).toEqual({
      content: 'execute-success',
    });
  });

  it('emits an info frame when the execution hit the row cap', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.execSql.mockResolvedValue({
      columns: ['id', 'name'],
      rows: [
        [1, '张三'],
        [2, '李四'],
      ],
      truncated: true,
      limit: 2,
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    const info = events.find(
      (e) => e.type === 'info' && String(e.data?.msg).includes('上限'),
    );
    expect(info).toBeDefined();
    expect(info?.data.msg).toContain('2');
    // Un-truncated runs (the happy path above) emit no extra info frame.
  });

  it('reserves prompt chars before the stream and charges content after', async () => {
    const m = makeService();
    happyMocks(m);
    const subject = { type: 'user' as const, id: 7 };
    m.quota.currentSubject.mockReturnValue(subject);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 'abcd' },
          ],
        },
        // reasoning is NOT part of the character budget.
        { type: 'reasoning', delta: 'thinking' },
        { type: 'content', delta: 'xy' },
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

    await run(1, () => collect(m.service.runPipeline(1, '查询所有用户')));

    // The 4-char prompt is reserved before the provider stream starts; the
    // 2-char output is charged after it ends.
    expect(m.quota.reserveChars).toHaveBeenCalledWith(1, subject, 4);
    expect(m.quota.chargeChars).toHaveBeenCalledWith(1, subject, 2);
  });

  it('runs select_datasource when the chat has no bound datasource', async () => {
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
    m.datasourceService.findAll.mockResolvedValue([
      { id: 2, name: 'ds2', description: null, type: 'sqlite' },
    ]);
    m.aiQuestionService.buildForSelectDatasource.mockReturnValue({
      engine: 'MySQL',
    });
    m.generatorService.selectDatasource.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'reasoning', delta: 'picking' },
        { type: 'result', data: { datasourceId: 2 } },
      ]),
    );
    m.datasourceService.findOne.mockResolvedValue({
      id: 2,
      name: 'ds2',
      type: 'sqlite',
      tables: [{ id: 5, tableName: 'orders', checked: true, fields: [] }],
    });
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'reasoning', delta: 'thinking' },
        {
          type: 'result',
          data: {
            success: true,
            sql: 'SELECT * FROM orders',
            tables: ['orders'],
            chartType: 'table',
            brief: '查询订单',
          },
        },
      ]),
    );
    m.sqlSafety.validate.mockReturnValue({ ok: true, tables: ['orders'] });
    m.datasourceService.execSql.mockResolvedValue({
      columns: ['id'],
      rows: [[1]],
    });
    m.generatorService.generateChart.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: { chartType: 'table', config: { type: 'table' } },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询订单')),
    );

    expect(types(events)).toBe(
      'id,question,info,datasource-result,datasource,info,sql-result,sql,brief,info,sql-data,info,chart,finish',
    );
    // select_datasource options built from findAll (null description →
    // undefined); lang detected from the han question text
    expect(m.aiQuestionService.buildForSelectDatasource).toHaveBeenCalledWith({
      question: '查询订单',
      datasources: [{ id: 2, name: 'ds2', description: undefined }],
      lang: 'zh-CN',
    });
    // chosen datasource + engine bound onto chat
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { datasourceId: 2, engineType: 'SQLite' },
    });
    expect(events.find((e) => e.type === 'datasource')!.data).toEqual({
      id: 2,
      datasource_name: 'ds2',
      engine_type: 'SQLite',
    });
    // CHOOSE_DATASOURCE log tagged + local-op=false (LLM step)
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          operate: 'CHOOSE_DATASOURCE',
          error: false,
          localOperation: false,
        }),
      }),
    );
  });

  it('stops at a SQL safety violation (no exec / no chart)', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.sqlSafety.validate.mockReturnValue({
      ok: false,
      tables: [],
      reason: '表 secrets 不在允许的白名单内',
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查秘密')),
    );

    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,sql,brief,error,finish',
    );
    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    expect(m.generatorService.generateChart).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '表 secrets 不在允许的白名单内',
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: '表 secrets 不在允许的白名单内' },
    });
    // The started row (create, error=false) is marked failed via
    // triggerLogError (update, error=true + operate + endedAt) on check_sql
    // failure.
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          operate: 'GENERATE_SQL',
          error: false,
          localOperation: false,
        }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL',
          endedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('stops at a SQL exec error (no chart)', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.execSql.mockRejectedValue(
      new Error('connection refused'),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,sql,brief,info,error,finish',
    );
    expect(m.generatorService.generateChart).not.toHaveBeenCalled();
    const msg = events.find((e) => e.type === 'error')!.data.content;
    expect(msg).toContain('SQL 执行失败');
    expect(msg).toContain('connection refused');
    // SQL-exec failure → startLog (create, error=false) then
    // triggerLogError (update, error=true + operate + endedAt).
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          operate: 'GENERATE_SQL',
          error: false,
          localOperation: false,
        }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL',
          endedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('errors when generateSql returns no result event', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'reasoning', delta: 'thinking' }]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,error,finish',
    );
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL 生成未返回结果',
    );
    expect(m.sqlSafety.validate).not.toHaveBeenCalled();
    // SQL-gen failure → startLog (create, error=false) then
    // triggerLogError (update, error=true + operate + endedAt).
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          operate: 'GENERATE_SQL',
          error: false,
          localOperation: false,
        }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL',
          endedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('threads recalled tableIds into buildSqlContext when recall hits', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 7, tableName: 'users', checked: true },
      { id: 9, tableName: 'orders', checked: true },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ tableIds: [7, 9] }),
    );
    // buildForResult gets the same narrowed schema
    expect(m.aiQuestionService.buildForResult).toHaveBeenCalledWith(
      expect.objectContaining({ tableIds: [7, 9] }),
    );
  });

  it('injects effective semantics even when the schema is not narrowed', async () => {
    const m = makeService();
    happyMocks(m);
    // One recalled table → the rule-2 cap is not exceeded, so the old code
    // skipped semantics entirely. The final decoration step must still load
    // them — and pass the keyword-matched part to the prompt.
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
    ]);
    const semantics = {
      tableMeanings: { users: '用户主表' },
      fieldNotes: {
        'users.id': { role: 'dimension', meaning: '用户 ID' },
      },
      // the default extraction yields 用户,订单 — the table is named by ALIAS
      tableAliases: { users: ['用户'] },
    };
    m.semanticService.effectiveAnnotations.mockResolvedValue(semantics);

    await run(1, () => collect(m.service.runPipeline(1, '查询用户')));

    expect(m.semanticService.effectiveAnnotations).toHaveBeenCalledWith(1, [
      'users',
    ]);
    // exact-keyword gate: the table meaning passes, the unnamed field does not
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({
        semantics: { tableMeanings: { users: '用户主表' }, fieldNotes: {} },
      }),
    );
  });

  it('injects NO curated semantics for tables/fields the keywords do not name', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
    ]);
    m.semanticService.effectiveAnnotations.mockResolvedValue({
      tableMeanings: { users: '用户主表' },
      fieldNotes: {
        'users.id': { role: 'dimension', meaning: '用户 ID' },
      },
      tableAliases: { users: ['会员'] },
      fieldAliases: { 'users.id': ['编号'] },
    });

    // keywords are 用户,订单 — none equals users / 会员 / id / 编号
    await run(1, () => collect(m.service.runPipeline(1, '查询所有用户')));

    expect(m.semanticService.effectiveAnnotations).toHaveBeenCalled();
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({
        semantics: { tableMeanings: {}, fieldNotes: {} },
      }),
    );
  });

  it('injects NO curated semantics when keyword extraction yields nothing', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
    ]);
    m.semanticService.effectiveAnnotations.mockResolvedValue({
      tableMeanings: { users: '用户主表' },
      fieldNotes: {},
      // the table name WOULD match a keyword — if there were any
      tableAliases: { users: ['用户'] },
    });
    m.generatorService.extractKeywords.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'messages', messages: [] },
        { type: 'content', delta: 'EMPTY' },
        { type: 'result', data: { keywords: 'EMPTY' } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询所有用户')),
    );

    // Known limitation, pinned: no keywords → no semantic decoration at all.
    expect(types(events)).toContain('finish');
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({
        semantics: { tableMeanings: {}, fieldNotes: {} },
      }),
    );
  });

  it('need_clarify carries meanings, candidate_tables and a preselect set', async () => {
    const m = makeService();
    happyMocks(m);
    // Four recalled candidates; one semantic row is enough to narrow rule 2
    // to users, leaving the other three as candidate_tables prompt entries.
    // Rule 2 only engages below the recall width — pin the cap to 1.
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'semantic.max_tables', value: '1' },
    ]);
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tables: [
        {
          id: 1,
          tableName: 'users',
          tableComment: '用户表',
          customComment: null,
          checked: true,
          fields: [],
        },
        {
          id: 2,
          tableName: 'orders',
          tableComment: '订单表',
          customComment: null,
          checked: true,
          fields: [],
        },
        {
          id: 3,
          tableName: 'products',
          tableComment: '商品表',
          customComment: null,
          checked: true,
          fields: [],
        },
        {
          id: 4,
          tableName: 'payments',
          tableComment: '支付表',
          customComment: null,
          checked: true,
          fields: [],
        },
      ],
    });
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
      { id: 2, tableName: 'orders', checked: true },
      { id: 3, tableName: 'products', checked: true },
      { id: 4, tableName: 'payments', checked: true },
    ]);
    m.semanticService.effectiveAnnotations.mockResolvedValue({
      tableMeanings: {
        users: '用户主表',
        orders: '订单主表',
        products: '商品主表',
        payments: '支付流水',
      },
      fieldNotes: {},
      // keywords are 用户,订单 → only orders is named (by alias)
      tableAliases: { orders: ['订单'] },
    });
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: false,
            needClarify: true,
            reason: '需要订单表 join',
            sql: '',
            tables: ['orders'],
            chartType: '',
            brief: '',
          },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '统计一下整体情况')),
    );

    const clarify = events.find((e) => e.type === 'clarify');
    expect(clarify).toBeDefined();
    expect(clarify!.data.reason).toBe('需要订单表 join');
    expect(clarify!.data.candidates).toEqual([
      {
        table_id: 1,
        table_name: 'users',
        comment: '用户表',
        meaning: '用户主表',
      },
      {
        table_id: 2,
        table_name: 'orders',
        comment: '订单表',
        meaning: '订单主表',
      },
      {
        table_id: 3,
        table_name: 'products',
        comment: '商品表',
        meaning: '商品主表',
      },
      {
        table_id: 4,
        table_name: 'payments',
        comment: '支付表',
        meaning: '支付流水',
      },
    ]);
    // Current schema (users) + the LLM's requested table (orders).
    expect(clarify!.data.suggested_table_ids).toEqual([1, 2]);

    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls[0][0] as {
      tableIds?: number[];
      candidateTables?: string;
    };
    expect(sqlCtx.tableIds).toEqual([1]);
    // Prompt block follows the exact-keyword gate: orders is named by the
    // keyword 订单 (alias) so its curated meaning shows; products was never
    // named, so the line falls back to the DB comment.
    expect(sqlCtx.candidateTables).toContain('- orders: 订单主表');
    expect(sqlCtx.candidateTables).toContain('- products: 商品表');
    expect(sqlCtx.candidateTables).not.toContain('- products: 商品主表');
    expect(sqlCtx.candidateTables).not.toContain('- users:');
    // the clarify card shown to the USER still carries every meaning
    expect(
      (clarify!.data.candidates as Array<{ meaning?: string }>).every(
        (c) => !!c.meaning,
      ),
    ).toBe(true);
  });

  it('skips candidate_tables when recall degrades to all checked tables', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.recallTables.mockResolvedValue([]);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: false,
            needClarify: true,
            reason: '缺少字段',
            sql: '',
            tables: ['users'],
            chartType: '',
            brief: '',
          },
        },
      ]),
    );

    await run(1, () => collect(m.service.runPipeline(1, '查询用户')));

    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls[0][0] as {
      candidateTables?: string;
    };
    expect(sqlCtx.candidateTables).toBeUndefined();
  });

  // MetaDataImprove M1: max_select is part of the clarify contract, not just
  // a frontend hint — the resume endpoint rejects over-picks.
  it('rejects a clarify answer exceeding the pending max_select', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 100,
      chatId: 1,
      oid: 1,
      createBy: 1,
      question: '统计一下',
      clarify: {
        record_id: 100,
        question: '统计一下',
        max_select: 1,
        candidates: [
          { table_id: 1, table_name: 'users', comment: '' },
          { table_id: 2, table_name: 'orders', comment: '' },
        ],
      },
      clarifyStatus: 'pending',
    });

    await expect(
      run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1, 2] })),
      ),
    ).rejects.toThrow('最多只能选择 1 张表');
    // The rejected answer is not persisted.
    expect(m.prisma.chatRecord.updateMany).not.toHaveBeenCalled();
  });

  // MetaDataImprove M1 multi-round: every supplement is replayed into the
  // next run's question and persisted as `texts` (legacy rows only have
  // `text`, so the fallback path is covered here).
  it('accumulates supplement texts across clarify rounds on resume', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 100,
      chatId: 1,
      oid: 1,
      createBy: 1,
      question: '统计一下',
      clarify: {
        record_id: 100,
        round: 1,
        question: '统计一下',
        max_select: 3,
        candidates: [{ table_id: 1, table_name: 'users', comment: '' }],
      },
      clarifyStatus: 'pending',
      clarifyRound: 1,
      clarifyAnswer: { text: '上一轮说明' },
    });

    await run(1, () =>
      collect(
        m.service.resumeClarified(100, {
          tableIds: [1],
          text: '这一轮说明',
          round: 1,
        }),
      ),
    );

    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({
        question: '统计一下\n上一轮说明\n这一轮说明',
      }),
    );
    expect(m.prisma.chatRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 100,
          oid: 1,
          clarifyStatus: 'pending',
          clarifyRound: 1,
        },
        data: expect.objectContaining({
          clarifyStatus: 'answered',
          clarifyAnswer: expect.objectContaining({
            texts: ['上一轮说明', '这一轮说明'],
          }),
        }),
      }),
    );
  });

  // The picked-table resume used to skip keyword extraction as "wasted". The
  // keywords are now the ONLY match source for metrics / naming rules / the
  // semantic prompt decoration, so the call must run there as well.
  it('a picked-table resume still extracts keywords and matches on them', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.generatorService.extractKeywords.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'content', delta: '支付金额' }]),
    );

    const events = await run(1, () =>
      collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
    );

    expect(types(events)).toContain('finish');
    expect(m.generatorService.extractKeywords).toHaveBeenCalledTimes(1);
    // the picked table replaced recall …
    expect(m.datasourceService.recallTables).not.toHaveBeenCalled();
    // … but the metric matcher still received the freshly extracted keywords
    expect(m.metricService.matchDefinitions).toHaveBeenCalledWith(
      1,
      new Set(['支付金额']),
      5,
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { extractedKeywords: '支付金额', expandedKeywords: '支付金额' },
    });
  });

  // Double-click / network retry: the conditional claim is the answer's only
  // writer, so exactly one request runs the pipeline and the other gets the
  // same 400 as an already-settled record.
  it('claims a pending clarify answer only once (concurrent resumes)', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    let pending = true;
    m.prisma.chatRecord.updateMany.mockImplementation(
      (args: {
        where: {
          id?: number;
          oid?: number;
          clarifyStatus?: string;
          clarifyRound?: number;
        };
      }) => {
        const where = args.where;
        if (where.id !== 100 || where.oid !== 1) {
          return Promise.resolve({ count: 0 });
        }
        // Model the DB: only the predicates actually supplied are enforced, so
        // dropping one from the claim silently widens the match instead of
        // failing. `clarifyStatus` must still be pending when asked for it.
        if (
          where.clarifyStatus !== undefined &&
          (where.clarifyStatus !== 'pending' || !pending)
        ) {
          return Promise.resolve({ count: 0 });
        }
        if (where.clarifyRound !== undefined && where.clarifyRound !== 1) {
          return Promise.resolve({ count: 0 });
        }
        pending = false;
        return Promise.resolve({ count: 1 });
      },
    );

    const results = await run(1, () =>
      Promise.allSettled([
        collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
        collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
      ]),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(rejected?.reason).toBeInstanceOf(BadRequestException);
    // Only the winner reached the SQL step.
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledTimes(1);
  });

  // Pre-token clients (deployed frontend/API consumers) omit `round`; the
  // fallback claim must still be single-writer.
  it('legacy resumes without a round token are still claimed once', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    let pending = true;
    m.prisma.chatRecord.updateMany.mockImplementation(
      (args: {
        where: {
          id?: number;
          oid?: number;
          clarifyStatus?: string;
          clarifyRound?: number;
        };
      }) => {
        const where = args.where;
        if (where.id !== 100 || where.oid !== 1) {
          return Promise.resolve({ count: 0 });
        }
        if (
          where.clarifyStatus !== undefined &&
          (where.clarifyStatus !== 'pending' || !pending)
        ) {
          return Promise.resolve({ count: 0 });
        }
        if (where.clarifyRound !== undefined && where.clarifyRound !== 1) {
          return Promise.resolve({ count: 0 });
        }
        pending = false;
        return Promise.resolve({ count: 1 });
      },
    );

    const results = await run(1, () =>
      Promise.allSettled([
        collect(m.service.resumeClarified(100, { tableIds: [1] })),
        collect(m.service.resumeClarified(100, { tableIds: [1] })),
      ]),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(rejected?.reason).toBeInstanceOf(BadRequestException);
    const where = m.prisma.chatRecord.updateMany.mock.calls[0][0].where;
    expect(where).not.toHaveProperty('clarifyRound');
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledTimes(1);
  });

  // A card rendered for an older round must not resume the newer pending one:
  // the stalled older answer would otherwise run the pipeline against the
  // wrong schema subset.
  it('rejects a stale clarify round without running the pipeline', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(2));
    m.prisma.chatRecord.updateMany.mockImplementation(
      (args: { where: { clarifyRound?: number } }) =>
        Promise.resolve({
          count:
            args.where.clarifyRound === undefined ||
            args.where.clarifyRound === 2
              ? 1
              : 0,
        }),
    );

    await expect(
      run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
      ),
    ).rejects.toThrow('不在待澄清状态');

    expect(m.prisma.chatRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 100,
          oid: 1,
          clarifyStatus: 'pending',
          clarifyRound: 1,
        }),
      }),
    );
    expect(m.aiQuestionService.buildSqlContext).not.toHaveBeenCalled();
  });

  // Skip is an answer too: it must go through the same pinned claim, or a
  // double-clicked skip could resume twice.
  it('claims the pending round on a skip answer', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(2));

    await run(1, () =>
      collect(m.service.resumeClarified(100, { skip: true, round: 2 })),
    );

    expect(m.prisma.chatRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ clarifyRound: 2 }),
        data: expect.objectContaining({
          clarifyStatus: 'skipped',
          clarifyAnswer: expect.objectContaining({ skip: true }),
        }),
      }),
    );
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalled();
  });

  // MetaDataImprove M3: the relation editor's X6 cells resolve into FK edges
  // (M3.1) and a default 2-hop bridge table joins the stuffed schema (M3.2) so the
  // LLM can write users←orders→products joins without hallucinating.
  it('stuffs the default 2-hop bridge table connecting two recalled tables', async () => {
    const m = makeService();
    happyMocks(m);
    const now = new Date();
    // users(7) / products(8) / orders(9); orders is the only connector.
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      // Raw graph.toJSON().cells as TableRelationship.vue saves them.
      tableRelation: [
        {
          id: 9,
          shape: 'er-rect',
          attrs: { label: { text: 'orders' } },
          ports: {
            items: [
              { id: 91, attrs: { portNameLabel: { text: 'user_id' } } },
              { id: 92, attrs: { portNameLabel: { text: 'product_id' } } },
            ],
          },
        },
        {
          id: 7,
          shape: 'er-rect',
          attrs: { label: { text: 'users' } },
          ports: {
            items: [{ id: 71, attrs: { portNameLabel: { text: 'id' } } }],
          },
        },
        {
          id: 8,
          shape: 'er-rect',
          attrs: { label: { text: 'products' } },
          ports: {
            items: [{ id: 81, attrs: { portNameLabel: { text: 'id' } } }],
          },
        },
        {
          id: 'e1',
          shape: 'edge',
          source: { cell: 9, port: 91 },
          target: { cell: 7, port: 71 },
        },
        {
          id: 'e2',
          shape: 'edge',
          source: { cell: 9, port: 92 },
          target: { cell: 8, port: 81 },
        },
      ],
      tables: [
        {
          id: 7,
          tableName: 'users',
          checked: true,
          fields: [{ id: 71, fieldName: 'id', checked: true }],
        },
        {
          id: 8,
          tableName: 'products',
          checked: true,
          fields: [{ id: 81, fieldName: 'id', checked: true }],
        },
        {
          id: 9,
          tableName: 'orders',
          checked: true,
          fields: [
            { id: 91, fieldName: 'user_id', checked: true },
            { id: 92, fieldName: 'product_id', checked: true },
          ],
        },
      ],
      createdAt: now,
    });
    // Recall surfaced only the two end tables.
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 7, tableName: 'users', checked: true },
      { id: 8, tableName: 'products', checked: true },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查询用户和商品')));

    // Bridge id 9 appended after the recalled pair.
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ tableIds: [7, 8, 9] }),
    );
  });

  it('stuffs a 3-hop bridge chain when join.bridge_max_hops is raised', async () => {
    const m = makeService();
    happyMocks(m);
    const now = new Date();
    // users(7) — orders(9) — products(8) — categories(10)
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [
        {
          fromTable: 'orders',
          fromField: 'user_id',
          toTable: 'users',
          toField: 'id',
        },
        {
          fromTable: 'orders',
          fromField: 'product_id',
          toTable: 'products',
          toField: 'id',
        },
        {
          fromTable: 'products',
          fromField: 'category_id',
          toTable: 'categories',
          toField: 'id',
        },
      ],
      tables: [
        { id: 7, tableName: 'users', checked: true, fields: [] },
        { id: 8, tableName: 'products', checked: true, fields: [] },
        { id: 9, tableName: 'orders', checked: true, fields: [] },
        { id: 10, tableName: 'categories', checked: true, fields: [] },
      ],
      createdAt: now,
    });
    // Recall surfaced only the two end tables of the 3-hop chain.
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 7, tableName: 'users', checked: true },
      { id: 10, tableName: 'categories', checked: true },
    ]);
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'join.bridge_max_hops', value: '3' },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查询用户和分类')));

    // Both intermediate tables are stuffed after the recalled pair.
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({
        tableIds: expect.arrayContaining([7, 8, 9, 10]),
      }),
    );
    const call = m.aiQuestionService.buildSqlContext.mock.calls[0][0] as {
      tableIds: number[];
    };
    expect(call.tableIds).toHaveLength(4);
  });

  it('clarify options include the bridge connecting two pool candidates', async () => {
    const m = makeService();
    happyMocks(m);
    const now = new Date();
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [
        {
          fromTable: 'orders',
          fromField: 'user_id',
          toTable: 'users',
          toField: 'id',
        },
        {
          fromTable: 'orders',
          fromField: 'product_id',
          toTable: 'products',
          toField: 'id',
        },
      ],
      tables: [
        {
          id: 1,
          tableName: 'users',
          customComment: null,
          tableComment: null,
          checked: true,
          fields: [],
        },
        {
          id: 2,
          tableName: 'products',
          customComment: null,
          tableComment: null,
          checked: true,
          fields: [],
        },
        {
          id: 3,
          tableName: 'orders',
          customComment: null,
          tableComment: null,
          checked: true,
          fields: [],
        },
        {
          id: 4,
          tableName: 'payments',
          customComment: null,
          tableComment: null,
          checked: true,
          fields: [],
        },
      ],
      createdAt: now,
    });
    // 3 candidates, none explicitly mentioned → the M1 gate fires.
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
      { id: 2, tableName: 'products', checked: true },
      { id: 4, tableName: 'payments', checked: true },
    ]);

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '统计一下数量')),
    );

    const clarify = events.find((e) => e.type === 'clarify');
    expect(clarify).toBeDefined();
    // orders joins the pickable options beyond the recall pool
    const names = clarify!.data.candidates.map(
      (c: { table_name: string }) => c.table_name,
    );
    expect(names).toContain('orders');
    // A pause spends one clarify round: the counter increments first, then the
    // payload stores the post-increment token the resume must echo. Other
    // pipeline steps also update the record, so match by shape and order.
    const updates = m.prisma.chatRecord.update.mock.calls.map(
      (call) =>
        call[0] as {
          data?: {
            clarifyRound?: unknown;
            clarify?: { round?: number };
            clarifyStatus?: string;
          };
        },
    );
    const incrementAt = updates.findIndex((u) => u.data?.clarifyRound != null);
    const payloadAt = updates.findIndex(
      (u) => u.data?.clarifyStatus === 'pending' && u.data?.clarify != null,
    );
    expect(incrementAt).toBeGreaterThanOrEqual(0);
    expect(payloadAt).toBeGreaterThan(incrementAt);
    expect(updates[incrementAt].data?.clarifyRound).toEqual({
      increment: 1,
    });
    expect(updates[payloadAt].data?.clarify?.round).toBe(1);
    // The SSE frame carries the same token the persisted payload has.
    expect(clarify!.data.round).toBe(1);
    expect(m.aiQuestionService.buildSqlContext).not.toHaveBeenCalled();
  });

  it('regenerate creates a new record linked back to the source', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '用户查询',
      origin: 0,
      recommendedQuestion: ['已缓存推荐'],
    });
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 50,
      chatId: 1,
      question: '查询所有用户',
    });
    m.prisma.chatRecord.create.mockResolvedValue({
      id: 101,
      chatId: 1,
      oid: 1,
      question: '查询所有用户',
      datasourceId: 1,
    });

    const events = await run(1, () =>
      collect(m.service.regenerate(1, 50, undefined)),
    );

    expect(types(events)).toBe(
      'id,regenerate_record_id,question,datasource,info,sql-result,sql,brief,info,sql-data,info,chart-result,chart,finish',
    );
    expect(m.prisma.chatRecord.create).toHaveBeenCalledWith({
      data: {
        chatId: 1,
        oid: 1,
        createBy: 1,
        question: '查询所有用户',
        regenerateRecordId: 50,
      },
    });
    // engine already bound → no re-bind update; title already custom → no title update
    expect(m.prisma.chat.update).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when the chat is missing / wrong oid', async () => {
    const m = makeService();
    m.prisma.chat.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m.service.runPipeline(1, '查询'))),
    ).rejects.toThrow(NotFoundException);
  });
});

// Reply language follows the question text (detect-language): every context
// builder receives the detected lang and the SSE info/error frames come from
// chat-messages in that language. The test user's profile is zh-CN (run),
// so an English question proves detection overrides the profile.
describe('ChatService reply language follows the question', () => {
  it('an English question threads lang=en through every builder + English info frames', async () => {
    const m = makeService();
    happyMocks(m);
    const events = await run(1, () =>
      collect(m.service.runPipeline(1, 'Show all users')),
    );

    // All status frames are English for the whole turn.
    const infos = events
      .filter((e) => e.type === 'info')
      .map((e) => e.data.msg);
    expect(infos).toEqual([
      'Generating SQL',
      'Executing SQL',
      'Generating chart',
    ]);
    expect(m.aiQuestionService.buildForKeywords).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'en' }),
    );
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'en' }),
    );
    expect(m.aiQuestionService.buildForResult).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'en' }),
    );
  });

  it('a Chinese question keeps zh-CN frames (profile default, no regression)', async () => {
    const m = makeService();
    happyMocks(m);
    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询所有用户')),
    );

    const infos = events
      .filter((e) => e.type === 'info')
      .map((e) => e.data.msg);
    expect(infos).toEqual(['正在生成SQL', '正在执行SQL', '正在生成图表']);
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'zh-CN' }),
    );
  });

  it('error frames follow the question language too', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'reasoning', delta: 'thinking' }]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, 'Show all users')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL generation returned no result',
    );
  });

  it('a Japanese question falls back to the profile language', async () => {
    const m = makeService();
    happyMocks(m);
    await run(1, () => collect(m.service.runPipeline(1, '売上を教えて')));

    // Kana is not zh/en → fallback = profile language (zh-CN for this user).
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'zh-CN' }),
    );
  });

  it('runAnalysis follows the source question language', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(
      sourceRecord({ question: 'Show all users' }),
    );

    const events = await run(1, () => collect(m.service.runAnalysis(1, 100)));

    const infos = events
      .filter((e) => e.type === 'info')
      .map((e) => e.data.msg);
    expect(infos).toEqual(['Generating analysis']);
    expect(m.aiQuestionService.buildForResult).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'en', customPromptType: 'ANALYSIS' }),
    );
  });
});

describe('ChatService runPipeline entry + select_datasource edges', () => {
  it('fails the record with the localized quota message when the budget is spent', async () => {
    const m = makeService();
    happyMocks(m);
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    m.quota.assertUnderBudget.mockRejectedValue(new QuotaExceededError(1000));

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toBe('id,question,error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '今日 LLM 交互字数预算（1000 字）已用完，请明天再试或联系管理员调整',
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        finish: true,
        error: events.find((e) => e.type === 'error')!.data.content,
      },
    });
    // Failed before any LLM call was made.
    expect(m.generatorService.extractKeywords).not.toHaveBeenCalled();
    expect(m.generatorService.generateSql).not.toHaveBeenCalled();
  });

  it('re-throws non-quota entry-check failures as a normal pipeline error', async () => {
    const m = makeService();
    happyMocks(m);
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    m.quota.assertUnderBudget.mockRejectedValue(new Error('quota db down'));

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toBe('id,question,error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'quota db down',
    );
  });

  it('select_datasource streams messages/content/usage and records the chosen ds', async () => {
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
      { id: 2, name: 'ds2', description: '销售库', type: 'sqlite' },
    ]);
    m.aiQuestionService.buildForSelectDatasource.mockReturnValue({});
    const usage = { promptTokens: 3, completionTokens: 4, totalTokens: 7 };
    m.generatorService.selectDatasource.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 's' },
          ],
        },
        { type: 'reasoning', delta: 'picking' },
        { type: 'content', delta: 'ds2' },
        { type: 'usage', usage },
        { type: 'result', data: { datasourceId: 2 } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询订单')),
    );

    // Both delta kinds are forwarded as datasource-result frames.
    const dsFrames = events.filter((e) => e.type === 'datasource-result');
    expect(dsFrames.map((e) => e.data)).toEqual(
      expect.arrayContaining([
        { reasoning_content: 'picking' },
        { content: 'ds2' },
      ]),
    );
    // A non-null description flows through as-is; usage lands in the endLog.
    expect(m.aiQuestionService.buildForSelectDatasource).toHaveBeenCalledWith({
      question: '查询订单',
      datasources: [{ id: 2, name: 'ds2', description: '销售库' }],
      lang: 'zh-CN',
    });
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tokenUsage: usage }),
      }),
    );
    // Chosen ds + engine bound onto the chat, then the closed loop completes.
    expect(m.prisma.chat.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { datasourceId: 2, engineType: 'SQLite' },
    });
    expect(types(events)).toContain('finish');
  });

  it('fails with datasourceNotSelected when select_datasource returns no result', async () => {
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
    m.datasourceService.findAll.mockResolvedValue([]);
    m.aiQuestionService.buildForSelectDatasource.mockReturnValue({});
    m.generatorService.selectDatasource.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'result', data: null }]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toBe('id,question,info,error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '未能选择数据源',
    );
  });

  it('contains a select_datasource generator crash (log marked errored, error frame)', async () => {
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
    m.datasourceService.findAll.mockResolvedValue([]);
    m.aiQuestionService.buildForSelectDatasource.mockReturnValue({});
    m.generatorService.selectDatasource.mockImplementation(() => {
      throw new Error('selector LLM down');
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'selector LLM down',
    );
    // The started CHOOSE_DATASOURCE log row is marked errored.
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          endedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('fails with unsupportedEngine for a datasource type with no engine mapping', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'mongodb',
      tables: [{ id: 1, tableName: 'users', checked: true, fields: [] }],
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toBe('id,question,error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '不支持的数据源类型',
    );
    // No engine → nothing bound onto the chat.
    expect(m.prisma.chat.update).not.toHaveBeenCalled();
  });

  it('skips the re-bind chat.update when datasource and engine are already bound', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: 'SQLite',
      title: '自定义标题',
      origin: null,
      recommendedQuestion: ['已缓存推荐'],
    });
    // No brief + no chartType → also exercises the "nothing to adopt" arms.
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: true,
            sql: 'SELECT 1',
            tables: [],
            chartType: '',
            brief: '',
          },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toBe(
      'id,question,datasource,info,sql,info,sql-data,info,chart-result,chart,finish',
    );
    // No re-bind, no title adoption, no brief frame.
    expect(m.prisma.chat.update).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'brief')).toBe(false);
    // brief '' → sqlAnswer/brief/chartType persist as null.
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { sql: 'SELECT 1', sqlAnswer: null, brief: null, chartType: null },
    });
  });
});

describe('ChatService regenerate edges', () => {
  it('404s when the chat is missing', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m.service.regenerate(1, 50))),
    ).rejects.toThrow(NotFoundException);
  });

  it('404s when the source record is missing', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m.service.regenerate(1, 50))),
    ).rejects.toThrow(NotFoundException);
  });

  it('fails with datasourceRequired when the chat has no bound datasource', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: null,
      origin: null,
      title: '新对话',
    });
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 50,
      chatId: 1,
      question: '查询所有用户',
    });
    m.prisma.chatRecord.create.mockResolvedValue({ id: 101, chatId: 1 });

    const events = await run(1, () => collect(m.service.regenerate(1, 50)));

    expect(types(events)).toBe('id,regenerate_record_id,question,error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '请先选择数据源',
    );
  });

  it('fails with unsupportedEngine for an unmapped datasource type', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 50,
      chatId: 1,
      question: '查询所有用户',
    });
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'mongodb',
      tables: [{ id: 1, tableName: 'users', checked: true, fields: [] }],
    });

    const events = await run(1, () => collect(m.service.regenerate(1, 50)));

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '不支持的数据源类型',
    );
  });

  it('contains a datasource load failure: error + finish + record marked failed', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 50,
      chatId: 1,
      question: '查询所有用户',
    });
    m.prisma.chatRecord.create.mockResolvedValue({ id: 101, chatId: 1 });
    m.datasourceService.findOne.mockRejectedValue(new Error('ds down'));

    const events = await run(1, () => collect(m.service.regenerate(1, 50)));

    expect(types(events)).toBe('id,regenerate_record_id,question,error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'ds down',
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 101 },
      data: { finish: true, error: 'ds down' },
    });
  });
});
