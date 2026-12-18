// ChatService spec — row-permission filtering and the ChatLog audit
// lifecycle (start_log/end_log, tokenUsage, save_error_message).
// The LLM generators are faked as async-iterables and every dependency is
// a jest.fn() bag — see src/testing/chat-service-harness.ts. Assertions cover
// BOTH the yielded SSE event sequence AND the ChatRecord/ChatLog persistence
// side-effects; every call runs inside a request context via run(oid, fn).
// Sibling files, one per pipeline stage: chat.service.sql / .clarify /
// .permission-audit / .chart-analysis / .records-errors .spec.ts.
import { asyncFrom, collect } from '../testing/async-iterable';
import { runAs as run } from '../testing/request-context';
import type { LlmGenEvent } from '../llm/generator.service';
import {
  happyMocks,
  makeService,
  retryRounds,
  types,
} from '../testing/chat-service-harness';

describe('ChatService Phase 11A §111 (runtime row-permission filter)', () => {
  it('non-admin + matching rule → executes the filtered SQL + tags GENERATE_SQL_WITH_PERMISSIONS', async () => {
    const m = makeService();
    happyMocks(m);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    m.generatorService.generateFilter.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: true,
            sql: 'SELECT * FROM `users` WHERE `age` > 18',
          },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询成年用户')),
    );

    // The filtered SQL is what gets executed (not the original).
    expect(m.datasourceService.execSql).toHaveBeenCalledWith(
      1,
      'SELECT * FROM `users` WHERE `age` > 18',
    );
    // The filtered SQL is re-yielded as the second `sql` event.
    const sqlEvents = events.filter((e) => e.type === 'sql');
    expect(sqlEvents.length).toBe(2);
    expect(sqlEvents[1].data).toEqual({
      content: 'SELECT * FROM `users` WHERE `age` > 18',
    });
    // The operate override (GENERATE_SQL → GENERATE_SQL_WITH_PERMISSIONS)
    // is written via endLog UPDATE, not the startLog INSERT. The start INSERT
    // carries the initial 'GENERATE_SQL' tag; endLog overrides it post-filter.
    const createCalls = m.prisma.chatLog.create.mock.calls as Array<
      Array<{ data: { operate?: string } }>
    >;
    const createOperates = createCalls.map((c) => c[0].data.operate);
    expect(createOperates).toContain('GENERATE_SQL'); // startLog initial tag
    const updateCalls = m.prisma.chatLog.update.mock.calls as Array<
      Array<{ data: { operate?: string } }>
    >;
    const updateOperates = updateCalls.map((c) => c[0].data.operate);
    expect(updateOperates).toContain('GENERATE_SQL_WITH_PERMISSIONS'); // endLog override
    // generateFilter was actually invoked (the filter re-gen ran).
    expect(m.generatorService.generateFilter).toHaveBeenCalled();
  });

  it('non-admin + no matching rules → executes the original SQL + tags GENERATE_SQL', async () => {
    const m = makeService();
    happyMocks(m);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([]); // no rules

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询所有用户')),
    );

    // Original SQL executed; generateFilter never called.
    expect(m.datasourceService.execSql).toHaveBeenCalledWith(
      1,
      'SELECT * FROM users',
    );
    expect(m.generatorService.generateFilter).not.toHaveBeenCalled();
    // Only one `sql` event (no re-yield).
    expect(events.filter((e) => e.type === 'sql').length).toBe(1);
    // The ChatLog row is tagged GENERATE_SQL. The startLog INSERT
    // carries 'GENERATE_SQL' (no filter ran → endLog keeps the same tag).
    const createCalls = m.prisma.chatLog.create.mock.calls as Array<
      Array<{ data: { operate?: string } }>
    >;
    const createOperates = createCalls.map((c) => c[0].data.operate);
    expect(createOperates).toContain('GENERATE_SQL');
    const updateCalls = m.prisma.chatLog.update.mock.calls as Array<
      Array<{ data: { operate?: string } }>
    >;
    const updateOperates = updateCalls.map((c) => c[0].data.operate);
    expect(updateOperates).not.toContain('GENERATE_SQL_WITH_PERMISSIONS');
  });

  it('non-admin + filter success:false → fails + tags GENERATE_SQL_WITH_PERMISSIONS error', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: 'BAD_SYNTAX!!' },
    ]);
    m.generatorService.generateFilter.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: { success: false, message: 'filter syntax error' },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询用户')),
    );

    // SQL execution never happens (the filter re-gen failed safely).
    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    // An error + finish event were yielded.
    expect(types(events)).toContain('error');
    expect(events.at(-1)?.type).toBe('finish');
    // The filter-fail path calls triggerLogError (UPDATE) with the
    // GENERATE_SQL_WITH_PERMISSIONS override + error=true + endedAt. The
    // startLog INSERT (create) carries the initial 'GENERATE_SQL' + error=false.
    const updateCalls = m.prisma.chatLog.update.mock.calls as Array<
      Array<{ data: { operate?: string; error?: boolean } }>
    >;
    const sqlLog = updateCalls
      .map((c) => c[0].data)
      .find((d) => d.operate === 'GENERATE_SQL_WITH_PERMISSIONS');
    expect(sqlLog).toBeDefined();
    expect(sqlLog?.error).toBe(true);
  });

  it('MCP-assistant origin (chatOrigin=1) bypasses the row-permission step', async () => {
    const m = makeService();
    happyMocks(m);
    // Chat origin 1 = MCP assistant → chatOrigin !== 1 guard short-circuits.
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: 1,
      engineType: null,
      title: '新对话',
      origin: 1,
      recommendedQuestion: ['已缓存推荐'],
    });

    await run(1, () => collect(m.service.runPipeline(1, '查询用户')));

    // isNormalUser is never consulted (origin guard short-circuits first).
    expect(m.rowPermissionService.isNormalUser).not.toHaveBeenCalled();
    expect(m.rowPermissionService.getRowFilters).not.toHaveBeenCalled();
    // Original SQL executed.
    expect(m.datasourceService.execSql).toHaveBeenCalledWith(
      1,
      'SELECT * FROM users',
    );
  });
});

describe('ChatService Phase 11C §115(c) (start_log/end_log lifecycle split)', () => {
  it('a mid-stream throw leaves a ChatLog row with error=true + endedAt (gap-c closure)', async () => {
    const m = makeService();
    happyMocks(m);
    // generateSql throws at call time (LLM down). Pre-11C the single-INSERT
    // persistLog created NO row on a mid-stream throw — the gap (c) closed
    // by the start/end split: startLog INSERTs first, the catch triggers the
    // error UPDATE, then re-throws (runPipeline's catch converts to an event).
    m.generatorService.generateSql.mockImplementation(() => {
      throw new Error('LLM down');
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // runPipeline's catch yields an error + finish (the throw is contained).
    expect(types(events)).toContain('error');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'LLM down',
    );
    // The row was INSERTed by startLog BEFORE the throw, then marked
    // failed via triggerLogError (UPDATE error=true + endedAt).
    // +1 EXTRACT_KEYWORDS pre-step row (it succeeds before the
    // generate_sql throw).
    expect(m.prisma.chatLog.create).toHaveBeenCalledTimes(2);
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          operate: 'GENERATE_SQL',
          error: false,
        }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledTimes(2);
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          error: true,
          endedAt: expect.any(Date),
        }),
      }),
    );
  });

  it('success path: one row per step with startedAt < endedAt (two-phase, not single INSERT)', async () => {
    const m = makeService();
    happyMocks(m);

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    // Two-phase — startLog INSERT (startedAt, no endedAt) then endLog
    // UPDATE (endedAt). The started row + its end update share the id (mock
    // returns id:1 for both); endedAt >= startedAt on the same logical row.
    expect(m.prisma.chatLog.create).toHaveBeenCalledTimes(3); // extract + sql + chart
    expect(m.prisma.chatLog.update).toHaveBeenCalledTimes(3);
    const createCall = m.prisma.chatLog.create.mock.calls[0][0] as {
      data: { startedAt: Date; endedAt?: Date };
    };
    const updateCall = m.prisma.chatLog.update.mock.calls[0][0] as {
      data: { endedAt: Date };
    };
    // startLog INSERT carries startedAt but NO endedAt (single-INSERT would
    // have set both at once).
    expect(createCall.data.startedAt).toBeInstanceOf(Date);
    expect(createCall.data.endedAt).toBeUndefined();
    expect(updateCall.data.endedAt).toBeInstanceOf(Date);
    expect(updateCall.data.endedAt.getTime()).toBeGreaterThanOrEqual(
      createCall.data.startedAt.getTime(),
    );
  });
});

describe('ChatService Phase 11D §115(f)/(g) (tokenUsage + messages column population)', () => {
  // Override generateSql to emit the full event set: messages-first +
  // content deltas + a final-chunk usage event. The SQL step's endLog UPDATE
  // should carry both the tokenUsage snapshot AND the post-stream messages
  // list (pre-stream snapshot + appended AI message carrying the streamed text).
  function sqlEvents(usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }): LlmGenEvent[] {
    const events: LlmGenEvent[] = [
      {
        type: 'messages',
        messages: [
          {
            type: 'system',
            queryprism_system: false,
            content: 'You are QueryPrism',
          },
          {
            type: 'human',
            queryprism_system: false,
            content: 'how many users?',
          },
        ],
      },
      { type: 'content', delta: 'SELECT ' },
      { type: 'content', delta: '1' },
    ];
    if (usage) events.push({ type: 'usage', usage });
    events.push({
      type: 'result',
      data: {
        success: true,
        sql: 'SELECT 1',
        tables: [],
        chartType: 'table',
        brief: 'one',
      },
    });
    return events;
  }

  it('successful SQL step → sql endLog carries tokenUsage + appended-AI messages', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>(
        sqlEvents({ promptTokens: 12, completionTokens: 34, totalTokens: 46 }),
      ),
    );

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    // The final-chunk usage snapshot lands in the sql endLog UPDATE.
    // messages carries the pre-stream list + an appended {type:'ai'}
    // message whose content is the accumulated streamed text.
    // Distinguish the sql endLog from the chart endLog: the SQL step emitted
    // content (not reasoning) → reasoningContent is null + operate is
    // GENERATE_SQL (admin happy path → no filter re-gen).
    const sqlEndLog = m.prisma.chatLog.update.mock.calls.find((c) => {
      const d = (
        c[0] as { data: { reasoningContent?: string; operate?: string } }
      ).data;
      return d.reasoningContent === null && d.operate === 'GENERATE_SQL';
    });
    expect(sqlEndLog).toBeDefined();
    const data = (
      sqlEndLog![0] as {
        data: { tokenUsage?: unknown; messages?: unknown };
      }
    ).data;
    expect(data.tokenUsage).toEqual({
      promptTokens: 12,
      completionTokens: 34,
      totalTokens: 46,
    });
    // messages is an array ending with the AI message (accumulated content).
    expect(Array.isArray(data.messages)).toBe(true);
    expect(data.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'system', queryprism_system: false }),
        expect.objectContaining({ type: 'human', queryprism_system: false }),
        expect.objectContaining({
          type: 'ai',
          queryprism_system: false,
          content: 'SELECT 1',
        }),
      ]),
    );
    const msgs = data.messages as Array<{ type: string; content: string }>;
    expect(msgs[msgs.length - 1]).toEqual(
      expect.objectContaining({ type: 'ai', content: 'SELECT 1' }),
    );
  });

  it('no usage event → sql endLog tokenUsage undefined (step still succeeds)', async () => {
    const m = makeService();
    happyMocks(m);
    // generateSql emits messages + content + result but NO usage event (LLM
    // didn't populate usage_metadata on the final chunk).
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>(sqlEvents(/* no usage */)),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // Step completed (finish event present — not an error path).
    expect(events.at(-1)?.type).toBe('finish');
    // No usage event → the sql endLog tokenUsage stays undefined
    // (the column is null in the DB; the UPDATE data omits the truthy value).
    const sqlEndLog = m.prisma.chatLog.update.mock.calls.find((c) => {
      const d = (
        c[0] as { data: { reasoningContent?: string; operate?: string } }
      ).data;
      return d.reasoningContent === null && d.operate === 'GENERATE_SQL';
    });
    expect(sqlEndLog).toBeDefined();
    const data = (
      sqlEndLog![0] as {
        data: { tokenUsage?: unknown };
      }
    ).data;
    expect(data.tokenUsage).toBeUndefined();
  });
});

describe('ChatService Phase 11E §115(d) save_error_message + (e) GENERATE_RECOMMENDED_QUESTIONS log', () => {
  // (d) record-level crash → bulk-mark every dangling ChatLog row errored.
  // TWO UPDATEs on a record-level crash: ChatRecord {error,finish,finish_time}
  // + ChatLog {finish_time,error=true} WHERE pid=rid AND finish_time IS NULL.
  // finishRecord already does the ChatRecord UPDATE; 11E adds the ChatLog
  // bulk-update (gap-d closure).
  it('record-level crash → chatLog.updateMany marks unfinished logs errored + endedAt', async () => {
    const m = makeService();
    happyMocks(m);
    // generateSql throws at call time (LLM down) → runPipeline's catch yields
    // error+finish via the `fail` helper → finishRecord(rid, msg) → the (d)
    // bulk-update fires (error ≠ null guard). The mid-stream-thrown sqlLog row
    // already has endedAt (set by triggerLogError) so the where:endedAt:null
    // filter excludes it — the bulk-update is the safety net for any log that
    // started but never got an endLog/triggerLogError.
    m.generatorService.generateSql.mockImplementation(() => {
      throw new Error('LLM down');
    });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'LLM down',
    );
    // bulk-update on every not-yet-finished log for the record.
    expect(m.prisma.chatLog.updateMany).toHaveBeenCalledTimes(1);
    expect(m.prisma.chatLog.updateMany).toHaveBeenCalledWith({
      where: { chatRecordId: 100, endedAt: null },
      data: { error: true, endedAt: expect.any(Date) },
    });
    // The ChatRecord UPDATE (the existing finishRecord body) still fires.
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: 'LLM down' },
    });
    // Both writes share ONE transaction — no half-applied state.
    expect(m.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(m.prisma.$transaction.mock.calls[0][0]).toHaveLength(2);
  });

  it('success path → chatLog.updateMany NOT called (error=null guard)', async () => {
    const m = makeService();
    happyMocks(m);

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    // The success path calls finishRecord(rid, null) → the bulk-update
    // is gated on error !== null (only fires on the record-crash path).
    // No dangling logs on success — every
    // step's endLog already fired.
    expect(m.prisma.chatLog.updateMany).not.toHaveBeenCalled();
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: null },
    });
  });

  // (e) runRecommendQuestions gets the 11C lifecycle (startLog/endLog/
  // triggerLogError) with operate='GENERATE_RECOMMENDED_QUESTIONS'. On
  // failure, triggerLogError fires on catch (the 11C pattern) — marks the
  // log errored at once instead of leaving it dangling.
  it('runRecommendQuestions success → 1 row operate=GENERATE_RECOMMENDED_QUESTIONS + endLog', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: '查询所有用户',
    });
    m.generatorService.generateGuessQuestion.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 'sys' },
            { type: 'human', queryprism_system: false, content: 'q' },
          ],
        },
        { type: 'content', delta: '["q1","q2"]' },
        {
          type: 'usage',
          usage: { promptTokens: 5, completionTokens: 7, totalTokens: 12 },
        },
        { type: 'result', data: { questions: ['q1', 'q2'] } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );

    // One ChatLog row INSERTed (startLog) with the recommend-questions tag.
    expect(m.prisma.chatLog.create).toHaveBeenCalledTimes(1);
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          chatRecordId: 100,
          operate: 'GENERATE_RECOMMENDED_QUESTIONS',
          error: false,
          localOperation: false,
        }),
      }),
    );
    // endLog UPDATE carries the appended-AI messages +
    // tokenUsage snapshot (reuses the 11D endLog signature).
    expect(m.prisma.chatLog.update).toHaveBeenCalledTimes(1);
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          tokenUsage: { promptTokens: 5, completionTokens: 7, totalTokens: 12 },
          endedAt: expect.any(Date),
        }),
      }),
    );
    // messages: the appended-AI message is the last element.
    const endLogCall = m.prisma.chatLog.update.mock.calls[0][0] as {
      data: { messages?: Array<{ type: string; content: string }> };
    };
    expect(Array.isArray(endLogCall.data.messages)).toBe(true);
    const msgs = endLogCall.data.messages!;
    expect(msgs[msgs.length - 1]).toEqual(
      expect.objectContaining({ type: 'ai', content: '["q1","q2"]' }),
    );
    // Terminal + finish still yield (existing behavior unchanged).
    expect(events.at(-1)?.type).toBe('finish');
  });

  it('runRecommendQuestions catch → triggerLogError marks the log errored', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      chatId: 1,
      question: '查询所有用户',
    });
    m.generatorService.generateGuessQuestion.mockImplementation(() => {
      throw new Error('LLM down');
    });

    const events = await run(1, () =>
      collect(m.service.runRecommendQuestions(100)),
    );

    // startLog INSERTed first (row exists), then triggerLogError on
    // the throw (marks it errored immediately).
    expect(m.prisma.chatLog.create).toHaveBeenCalledTimes(1);
    expect(m.prisma.chatLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          operate: 'GENERATE_RECOMMENDED_QUESTIONS',
          error: false,
        }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledTimes(1);
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: expect.objectContaining({
          error: true,
          endedAt: expect.any(Date),
        }),
      }),
    );
    // The existing error+finish yield behavior is preserved.
    expect(types(events)).toBe('error,finish');
    // finishRecord NOT called (the record itself isn't errored — only the
    // recommend-questions step failed; the record's finish/error stay untouched).
    expect(m.prisma.chatRecord.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ finish: true }),
      }),
    );
  });

  // (e) 4 history loaders exclude GENERATE_RECOMMENDED_QUESTIONS from the
  // `logs` include (the recommend-questions
  // log is a background task, not a user-visible step). The actual loaders are
  // getRecordLogs/getRecordUsage/getRecordLogHistory + getWithData. All 4 get
  // the filter for parity-completeness.
  it('getRecordLogHistory → logs include excludes GENERATE_RECOMMENDED_QUESTIONS', async () => {
    const m = makeService();
    // toChatLogHistorySnake reads record.createdAt/updatedAt on the empty-logs
    // path — seed them so the mapper doesn't crash (the assertion is on the
    // findFirst CALL ARGS, not the return shape).
    const ts = new Date('2026-01-01T00:00:00Z');
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 100,
      createdAt: ts,
      updatedAt: ts,
      logs: [],
    });

    await run(1, () => m.service.getRecordLogHistory(100));

    expect(m.prisma.chatRecord.findFirst).toHaveBeenCalledWith({
      where: {
        id: 100,
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
      include: {
        logs: {
          where: { operate: { not: 'GENERATE_RECOMMENDED_QUESTIONS' } },
          orderBy: { startedAt: 'asc' },
        },
      },
    });
  });

  it('getRecordUsage → logs include excludes GENERATE_RECOMMENDED_QUESTIONS', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      id: 100,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      logs: [],
    });

    await run(1, () => m.service.getRecordUsage(1, 100));

    expect(m.prisma.chatRecord.findFirst).toHaveBeenCalledWith({
      where: {
        id: 100,
        chatId: 1,
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
      include: {
        logs: {
          where: { operate: { not: 'GENERATE_RECOMMENDED_QUESTIONS' } },
          orderBy: { startedAt: 'asc' },
        },
      },
    });
  });

  it('getRecordLogs → logs include excludes GENERATE_RECOMMENDED_QUESTIONS', async () => {
    const m = makeService();
    m.prisma.chatRecord.findFirst.mockResolvedValue({ id: 100, logs: [] });

    await run(1, () => m.service.getRecordLogs(1, 100));

    expect(m.prisma.chatRecord.findFirst).toHaveBeenCalledWith({
      where: {
        id: 100,
        chatId: 1,
        oid: 1,
        OR: [{ createBy: 1 }, { createBy: null }],
      },
      include: {
        logs: {
          where: { operate: { not: 'GENERATE_RECOMMENDED_QUESTIONS' } },
          orderBy: { startedAt: 'asc' },
        },
      },
    });
  });

  it('getWithData → records.logs include excludes GENERATE_RECOMMENDED_QUESTIONS', async () => {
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
});

describe('ChatService row-permission filter deep arms', () => {
  it('fails closed on a null filter result instead of running the unfiltered SQL', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    const usage = { promptTokens: 7, completionTokens: 8, totalTokens: 15 };
    m.generatorService.generateFilter.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [],
        },
        { type: 'reasoning', delta: 'merging' },
        { type: 'content', delta: '{"sql":' },
        { type: 'usage', usage },
        { type: 'result', data: null },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // Null filterResult (unparseable) → fail closed, NO execution at all.
    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '行权限合并结果不可用，已拒绝执行未过滤的 SQL',
    );
    // Filter reasoning/content still fold into the same sql log row; the
    // filter usage fills in because generateSql emitted none.
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reasoningContent: 'thinkingmerging',
          tokenUsage: usage,
          error: true,
          operate: 'GENERATE_SQL_WITH_PERMISSIONS',
        }),
      }),
    );
  });
  it('rejects and retries when the filter merge succeeds without SQL text', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 1);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    const emptyMerge = asyncFrom<LlmGenEvent>([
      { type: 'result', data: { success: true, sql: '' } },
    ]);
    m.generatorService.generateFilter
      .mockReturnValueOnce(emptyMerge)
      .mockReturnValueOnce(emptyMerge);

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // The unfiltered SQL is never executed; both rounds are rejected.
    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toEqual({
      round: 1,
      max_rounds: 1,
      stage: 'filter',
      gate_id: 'row_filter_merge',
      error: '行权限合并结果不可用，已拒绝执行未过滤的 SQL',
      msg: '正在重新生成 SQL（第 1/1 轮）：行权限合并结果不可用，已拒绝执行未过滤的 SQL',
    });
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '已重试 1 轮仍失败：行权限合并结果不可用，已拒绝执行未过滤的 SQL',
    );
    // the feedback fed back is the one BEFORE the merge
    const retryPrompt = m.generatorService.generateSql.mock.calls[1][0] as {
      sqlFeedback?: string;
    };
    expect(retryPrompt.sqlFeedback).toContain(
      '<sql>\nSELECT * FROM users\n</sql>\n<error>行权限合并结果不可用，已拒绝执行未过滤的 SQL</error>',
    );
  });
  it('rejects SQL referencing a denied column and fails when the budget is 0', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getColumnPermissions.mockResolvedValue([
      { table: 'users', denied: ['salary'] },
    ]);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: { success: true, sql: 'SELECT u.salary FROM users u' },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    const err = events.find((e) => e.type === 'error');
    expect(err?.data.content).toBe(
      '引用了无权限的列（users.salary），已拒绝执行',
    );
  });

  it('rejects SELECT * when the referenced table denies any column', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getColumnPermissions.mockResolvedValue([
      { table: 'users', denied: ['salary'] },
    ]);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'result', data: { success: true, sql: 'SELECT * FROM users' } },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === 'error')?.data.content).toContain(
      'users.*',
    );
  });

  it('retries and executes once the next round avoids the denied column', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 1);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getColumnPermissions.mockResolvedValue([
      { table: 'users', denied: ['salary'] },
    ]);
    m.generatorService.generateSql
      .mockReturnValueOnce(
        asyncFrom<LlmGenEvent>([
          {
            type: 'result',
            data: { success: true, sql: 'SELECT u.salary FROM users u' },
          },
        ]),
      )
      .mockReturnValueOnce(
        asyncFrom<LlmGenEvent>([
          {
            type: 'result',
            data: { success: true, sql: 'SELECT u.id FROM users u' },
          },
        ]),
      );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toMatchObject({ stage: 'column', round: 1 });
    // the second (clean) round executed
    expect(m.datasourceService.execSql).toHaveBeenCalledTimes(1);
    expect(m.datasourceService.execSql).toHaveBeenCalledWith(
      1,
      'SELECT u.id FROM users u',
    );
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('executes the merged SQL when every fragment survives the merge', async () => {
    const m = makeService();
    happyMocks(m);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    const merged = "SELECT * FROM users WHERE age > 18 AND status = 'A'";
    m.generatorService.generateFilter.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'result', data: { success: true, sql: merged } },
      ]),
    );
    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );
    expect(m.datasourceService.execSql).toHaveBeenCalledWith(1, merged);
    expect(events.filter((e) => e.type === 'sql-retry')).toHaveLength(0);
  });

  it('rejects the merged SQL when a fragment is dropped from it', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 1);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    const dropped = "SELECT * FROM users WHERE status = 'A'";
    m.generatorService.generateFilter.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'result', data: { success: true, sql: dropped } },
      ]),
    );
    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );
    // The fragment-free merged SQL is never executed.
    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toMatchObject({ stage: 'filter', round: 1 });
    expect(String(retry?.data?.error)).toContain(
      '行权限过滤片段未出现在合并后的 SQL 中',
    );
    expect(events.find((e) => e.type === 'error')?.data.content).toContain(
      '已重试 1 轮仍失败：行权限过滤片段未出现在合并后的 SQL 中',
    );
  });

  it('fails the record when the re-generated filtered SQL fails re-safety', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    m.generatorService.generateFilter.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'result', data: { success: true, sql: 'DROP TABLE users' } },
      ]),
    );
    // 1st validate: original SQL ok. 2nd validate: filtered SQL rejected.
    m.sqlSafety.validate
      .mockReturnValueOnce({ ok: true, tables: ['users'] })
      .mockReturnValueOnce({ ok: false, tables: [], reason: '禁止删除表' });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toContain('error');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '禁止删除表',
    );
    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    // The sql log row is errored under the filter operate tag.
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL_WITH_PERMISSIONS',
        }),
      }),
    );
  });

  it('falls back to filterSafetyFailed when the re-safety rejection has no reason', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    m.generatorService.generateFilter.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        { type: 'result', data: { success: true, sql: 'DELETE FROM users' } },
      ]),
    );
    m.sqlSafety.validate
      .mockReturnValueOnce({ ok: true, tables: ['users'] })
      .mockReturnValueOnce({ ok: false, tables: [] });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '行权限 SQL 安全校验失败',
    );
  });

  it('renders non-Error exec failures via String()', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.execSql.mockRejectedValue('raw string failure');

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // no code → retryable: the four default rounds are spent before the
    // record fails with the spent-budget text
    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(5);
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '已重试 4 轮仍失败：SQL 执行失败: raw string failure',
    );
  });
});
