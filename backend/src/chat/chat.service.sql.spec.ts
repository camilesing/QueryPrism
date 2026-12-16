// ChatService spec — the SQL stage: the rejected-SQL regeneration loop, the
// intent cross-check gate, and the runCore arms over SQL result shapes.
// The LLM generators are faked as async-iterables and every dependency is
// a jest.fn() bag — see src/testing/chat-service-harness.ts. Assertions cover
// BOTH the yielded SSE event sequence AND the ChatRecord/ChatLog persistence
// side-effects; every call runs inside a request context via run(oid, fn).
// Sibling files, one per pipeline stage: chat.service.sql / .clarify /
// .permission-audit / .chart-analysis / .records-errors .spec.ts.
import { asyncFrom, collect } from '../testing/async-iterable';
import { runAs as run } from '../testing/request-context';
import type { AiModelQuestion } from '../llm/ai-question';
import type { LlmGenEvent } from '../llm/generator.service';
import {
  happyMocks,
  makeService,
  retryRounds,
  types,
} from '../testing/chat-service-harness';

describe('ChatService SQL retry loop (rejected SQL → LLM regeneration)', () => {
  /** The context the Nth generateSql call received (0-based). */
  function genCtx(
    m: ReturnType<typeof makeService>,
    call: number,
  ): AiModelQuestion {
    return m.generatorService.generateSql.mock.calls[
      call
    ][0] as AiModelQuestion;
  }

  /** A successful generate_sql round for `sql` (one reasoning delta). */
  function sqlRound(sql: string, brief = ''): AsyncIterable<LlmGenEvent> {
    return asyncFrom<LlmGenEvent>([
      { type: 'reasoning', delta: `writing ${sql}` },
      {
        type: 'result',
        data: {
          success: true,
          sql,
          tables: ['users'],
          chartType: 'bar',
          brief,
        },
      },
    ]);
  }
  it('feeds an execution error back to the LLM and succeeds on the retry', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.generateSql
      .mockReturnValueOnce(sqlRound('SELECT * FROM users'))
      .mockReturnValueOnce(sqlRound('SELECT id FROM users', '查询用户'));
    m.datasourceService.execSql
      .mockRejectedValueOnce(new Error('no such column: name'))
      .mockResolvedValueOnce({ columns: ['id'], rows: [[1]] });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,sql,info,sql-retry,info,sql-result,sql,brief,info,sql-data,info,chart-result,chart,finish',
    );
    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toEqual({
      round: 1,
      max_rounds: 4,
      stage: 'execute',
      gate_id: 'execute_retryable',
      error: 'no such column: name',
      msg: '正在重新生成 SQL（第 1/4 轮）：SQL 执行失败: no such column: name',
    });
    // Round 1 ran the plain prompt; round 2 carried the rejected SQL + error.
    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(2);
    expect(genCtx(m, 0).sqlFeedback).toBeUndefined();
    expect(genCtx(m, 1).sqlFeedback ?? '').toContain(
      '### Attempt 1 — failed at execution\n<sql>\nSELECT * FROM users\n</sql>\n<error>no such column: name</error>',
    );
    // the client sees the SQL replaced; the record keeps the final one
    expect(
      events.flatMap((e) => (e.type === 'sql' ? [e.data.content] : [])),
    ).toEqual(['SELECT * FROM users', 'SELECT id FROM users']);
    expect(m.datasourceService.execSql).toHaveBeenLastCalledWith(
      1,
      'SELECT id FROM users',
    );
    // the rejected round's log row is errored; the retry row closes clean
    // (cast the calls first — `no-unsafe-return` is not relaxed for specs)
    const startedOps = (
      m.prisma.chatLog.create.mock.calls as Array<
        Array<{ data: { operate: string } }>
      >
    ).map((c) => c[0].data.operate);
    expect(startedOps).toEqual(
      expect.arrayContaining(['GENERATE_SQL', 'GENERATE_SQL_RETRY']),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ error: true, operate: 'GENERATE_SQL' }),
      }),
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ operate: 'GENERATE_SQL_RETRY' }),
      }),
    );
    expect(events.at(-1)?.type).toBe('finish');
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('stops after retry.max_rounds rounds and reports the spent budget', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 2);
    m.datasourceService.execSql.mockRejectedValue(
      new Error('no such column: name'),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(3);
    expect(m.datasourceService.execSql).toHaveBeenCalledTimes(3);
    expect(
      events.flatMap((e) => (e.type === 'sql-retry' ? [e.data.round] : [])),
    ).toEqual([1, 2]);
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '已重试 2 轮仍失败：SQL 执行失败: no such column: name',
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        finish: true,
        error: '已重试 2 轮仍失败：SQL 执行失败: no such column: name',
      },
    });
    expect(m.generatorService.generateChart).not.toHaveBeenCalled();
  });

  it('does not retry an error the LLM cannot fix (code-only)', async () => {
    const m = makeService();
    happyMocks(m);
    // code-only shape: the message does not match the text fallback, so this
    // pins that the RAW error object reaches the classifier
    m.datasourceService.execSql.mockRejectedValue(
      Object.assign(
        new Error(
          'administrator shutdown: terminating connection due to administrator command',
        ),
        { code: '57P01' },
      ),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(1);
    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,sql,brief,info,error,finish',
    );
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL 执行失败: administrator shutdown: terminating connection due to administrator command',
    );
  });

  it('retry.max_rounds = 0 keeps the pre-retry behavior for a fixable error', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.datasourceService.execSql.mockRejectedValue(
      new Error('no such column: name'),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(1);
    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,sql,brief,info,error,finish',
    );
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL 执行失败: no such column: name',
    );
  });
  it('retries a safety rejection with the validator reason', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 1);
    m.sqlSafety.validate
      .mockReturnValueOnce({
        ok: false,
        tables: [],
        gate: 'safety_table_whitelist',
        reason: '表 secrets 不在允许的白名单内',
      })
      .mockReturnValueOnce({ ok: true, tables: ['users'] });
    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // rejected before execution → round 1 has no "executing SQL" info frame
    expect(types(events)).toBe(
      'id,question,datasource,info,sql-result,sql,brief,sql-retry,info,sql-result,sql,brief,info,sql-data,info,chart-result,chart,finish',
    );
    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toEqual({
      round: 1,
      max_rounds: 1,
      stage: 'safety',
      gate_id: 'safety_table_whitelist',
      error: '表 secrets 不在允许的白名单内',
      msg: '正在重新生成 SQL（第 1/1 轮）：表 secrets 不在允许的白名单内',
    });
    expect(genCtx(m, 1).sqlFeedback).toContain(
      '### Attempt 1 — rejected by safety check\n<sql>\nSELECT * FROM users\n</sql>\n<error>表 secrets 不在允许的白名单内</error>',
    );
    expect(m.datasourceService.execSql).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    // the rejected round's log row keeps that round's content
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL',
          reasoningContent: 'thinking',
        }),
      }),
    );
  });
  it('retries when the LLM returns an empty SQL', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.generateSql
      .mockReturnValueOnce(
        asyncFrom<LlmGenEvent>([
          {
            type: 'result',
            data: {
              success: true,
              sql: '',
              tables: [],
              chartType: '',
              brief: '',
            },
          },
        ]),
      )
      .mockReturnValueOnce(sqlRound('SELECT id FROM users', '查询用户'));

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toEqual({
      round: 1,
      max_rounds: 4,
      stage: 'generate',
      gate_id: 'generate_sql_unusable',
      error:
        'No usable SQL was returned (the output was not valid JSON, "sql" was empty, or "success" was false).',
      msg: '正在重新生成 SQL（第 1/4 轮）：SQL 为空',
    });
    // a generate rejection has no SQL to show (the rules footer mentions
    // `<sql>` literally, so pin the opening tag at line start)
    expect(genCtx(m, 1).sqlFeedback).toContain(
      '### Attempt 1 — no usable SQL returned\n<error>',
    );
    expect(genCtx(m, 1).sqlFeedback).not.toContain('<sql>\n');
    expect(m.datasourceService.execSql).toHaveBeenCalledWith(
      1,
      'SELECT id FROM users',
    );
    // the rejected round's log row is flagged and carries the (empty) content
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL',
          reasoningContent: null,
        }),
      }),
    );
  });
  it('retries when the row-permission merge produces SQL that fails re-safety', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 1);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    m.generatorService.generateFilter
      .mockReturnValueOnce(
        asyncFrom<LlmGenEvent>([
          { type: 'result', data: { success: true, sql: 'DROP TABLE users' } },
        ]),
      )
      .mockReturnValueOnce(
        asyncFrom<LlmGenEvent>([
          {
            type: 'result',
            data: {
              success: true,
              sql: 'SELECT * FROM users WHERE age > 18',
            },
          },
        ]),
      );
    m.sqlSafety.validate
      .mockReturnValueOnce({ ok: true, tables: ['users'] }) // round 1 safety
      .mockReturnValueOnce({ ok: false, tables: [], reason: '禁止删除表' }) // round 1 re-safety
      .mockReturnValue({ ok: true, tables: ['users'] }); // round 2: both

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toEqual({
      round: 1,
      max_rounds: 1,
      stage: 'filter',
      gate_id: 'row_filter_resafety',
      error: '禁止删除表',
      msg: '正在重新生成 SQL（第 1/1 轮）：禁止删除表',
    });
    // the feedback names the MERGED sql — the one that was rejected
    expect(genCtx(m, 1).sqlFeedback).toContain(
      '<sql>\nDROP TABLE users\n</sql>\n<error>禁止删除表</error>',
    );
    expect(m.datasourceService.execSql).toHaveBeenCalledTimes(1);
    expect(m.datasourceService.execSql).toHaveBeenCalledWith(
      1,
      'SELECT * FROM users WHERE age > 18',
    );
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL_WITH_PERMISSIONS',
          reasoningContent: 'thinking',
        }),
      }),
    );
  });

  it('feeds back every rejected attempt, not only the latest', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 2);
    m.datasourceService.execSql
      .mockRejectedValueOnce(new Error('no such column: name'))
      .mockRejectedValueOnce(new Error('relation "usr" does not exist'))
      .mockResolvedValueOnce({ columns: ['id'], rows: [[1]] });

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(3);
    const second = genCtx(m, 1).sqlFeedback ?? '';
    expect(second).toContain('<error>no such column: name</error>');
    expect(second).not.toContain('### Attempt 2');
    const third = genCtx(m, 2).sqlFeedback ?? '';
    expect(third).toContain(
      '### Attempt 1 — failed at execution\n<sql>\nSELECT * FROM users\n</sql>\n<error>no such column: name</error>',
    );
    expect(third).toContain('### Attempt 2 — failed at execution');
    expect(third).toContain('<error>relation "usr" does not exist</error>');
  });

  it('judges a coded error by its code, never by its message text', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 1);
    m.datasourceService.execSql
      .mockRejectedValueOnce(
        Object.assign(
          new Error(
            'invalid input syntax for type numeric: "password authentication failed"',
          ),
          { code: '22P02' },
        ),
      )
      .mockResolvedValueOnce({ columns: ['id'], rows: [[1]] });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // the message alone would look non-retryable; the code decides
    expect(types(events)).toContain('sql-retry');
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
  it('retries when the row-permission merge itself fails, feeding back the pre-merge SQL', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 1);
    m.rowPermissionService.isNormalUser.mockReturnValue(true);
    m.rowPermissionService.getRowFilters.mockResolvedValue([
      { table: 'users', filter: '(`age` > 18)' },
    ]);
    m.generatorService.generateFilter
      .mockReturnValueOnce(
        asyncFrom<LlmGenEvent>([
          {
            type: 'result',
            data: { success: false, message: 'filter syntax error' },
          },
        ]),
      )
      .mockReturnValueOnce(
        asyncFrom<LlmGenEvent>([
          {
            type: 'result',
            data: {
              success: true,
              sql: 'SELECT * FROM users WHERE age > 18',
            },
          },
        ]),
      );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toEqual({
      round: 1,
      max_rounds: 1,
      stage: 'filter',
      gate_id: 'row_filter_merge',
      error: 'filter syntax error',
      msg: '正在重新生成 SQL（第 1/1 轮）：filter syntax error',
    });
    // the SQL fed back is the one BEFORE the merge
    expect(genCtx(m, 1).sqlFeedback).toContain(
      '<sql>\nSELECT * FROM users\n</sql>\n<error>filter syntax error</error>',
    );
    expect(m.datasourceService.execSql).toHaveBeenCalledTimes(1);
    expect(m.datasourceService.execSql).toHaveBeenCalledWith(
      1,
      'SELECT * FROM users WHERE age > 18',
    );
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL_WITH_PERMISSIONS',
          reasoningContent: 'thinking',
        }),
      }),
    );
  });

  it('closes only the final round in the SQL log, with that round alone', async () => {
    const m = makeService();
    happyMocks(m);
    const usage = (n: number) => ({
      promptTokens: n,
      completionTokens: n,
      totalTokens: 2 * n,
    });
    const round = (delta: string, answer: string, sql: string, n: number) =>
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 'S' },
          ],
        },
        { type: 'reasoning', delta },
        { type: 'content', delta: answer },
        { type: 'usage', usage: usage(n) },
        {
          type: 'result',
          data: {
            success: true,
            sql,
            tables: ['users'],
            chartType: 'bar',
            brief: '',
          },
        },
      ]);
    m.generatorService.generateSql
      .mockReturnValueOnce(round('first try', 'a1', 'SELECT * FROM users', 1))
      .mockReturnValueOnce(
        round('second try', 'a2', 'SELECT id FROM users', 2),
      );
    m.datasourceService.execSql
      .mockRejectedValueOnce(new Error('no such column: name'))
      .mockResolvedValueOnce({ columns: ['id'], rows: [[1]] });

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    const sqlEndLogs = (
      m.prisma.chatLog.update.mock.calls as Array<
        Array<{
          data: {
            error?: boolean;
            operate?: string;
            reasoningContent?: string | null;
            tokenUsage?: unknown;
          };
        }>
      >
    )
      .map((c) => c[0].data)
      .filter(
        (d) =>
          d.error !== true &&
          typeof d.operate === 'string' &&
          d.operate.startsWith('GENERATE_SQL'),
      );
    expect(sqlEndLogs).toHaveLength(1);
    expect(sqlEndLogs[0].reasoningContent).toBe('second try');
    expect(sqlEndLogs[0].tokenUsage).toEqual(usage(2));
    // …and the REJECTED round's own row keeps that round's content
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL',
          reasoningContent: 'first try',
          tokenUsage: usage(1),
          // the prompt snapshot with the round's own answer appended
          messages: [
            { type: 'system', queryprism_system: false, content: 'S' },
            { type: 'ai', queryprism_system: false, content: 'a1' },
          ],
        }),
      }),
    );
  });

  it('fails with the stage text, not the budget text, on a non-retryable retry round', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 4);
    m.datasourceService.execSql
      .mockRejectedValueOnce(new Error('no such column: name'))
      .mockRejectedValueOnce(
        Object.assign(new Error('sorry, max_client_conn reached'), {
          code: '53300',
        }),
      );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(2);
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL 执行失败: sorry, max_client_conn reached',
    );
  });

  it('charges every retry round against the LLM character budget', async () => {
    const m = makeService();
    happyMocks(m);
    const subject = { type: 'user' as const, id: 7 };
    m.quota.currentSubject.mockReturnValue(subject);
    const round = (sql: string) =>
      asyncFrom<LlmGenEvent>([
        {
          type: 'messages',
          messages: [
            { type: 'system', queryprism_system: false, content: 'abcd' },
          ],
        },
        {
          type: 'result',
          data: {
            success: true,
            sql,
            tables: ['users'],
            chartType: 'bar',
            brief: '',
          },
        },
      ]);
    m.generatorService.generateSql
      .mockReturnValueOnce(round('SELECT * FROM users'))
      .mockReturnValueOnce(round('SELECT id FROM users'));
    m.datasourceService.execSql
      .mockRejectedValueOnce(new Error('no such column: name'))
      .mockResolvedValueOnce({ columns: ['id'], rows: [[1]] });

    await run(1, () => collect(m.service.runPipeline(1, '查询')));

    // one reservation per generate_sql round — the retry round is not free
    // exactly two: the default keyword-extraction mock emits an EMPTY messages
    // list and the chart mock emits none, so nothing else reserves a prompt
    expect(m.quota.reserveChars).toHaveBeenCalledTimes(2);
    expect(m.quota.reserveChars).toHaveBeenCalledWith(1, subject, 4);
  });
});

describe('ChatService intent cross-check gate', () => {
  /** Turn the gate on; shares the findMany mock with retryRounds, so this
   *  sets both parameters in one go. */
  function withIntent(m: ReturnType<typeof makeService>, rounds: number): void {
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'retry.max_rounds', value: String(rounds) },
      { name: 'intent_check.enabled', value: 'true' },
    ]);
  }

  it('is off by default — the verdict generator is never called', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 4);
    m.generatorService.generateIntentCheck.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: { success: true, pass: false, reason: 'x', error: false },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.generatorService.generateIntentCheck).not.toHaveBeenCalled();
    expect(m.datasourceService.execSql).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('passes the round through when the verdict says pass', async () => {
    const m = makeService();
    happyMocks(m);
    withIntent(m, 4);
    m.generatorService.generateIntentCheck.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: { success: true, pass: true, reason: '', error: false },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.generatorService.generateIntentCheck).toHaveBeenCalledTimes(1);
    expect(m.datasourceService.execSql).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('rejects with stage intent, feeds the SQL back, and fails when the budget runs out', async () => {
    const m = makeService();
    happyMocks(m);
    withIntent(m, 1);
    let round = 0;
    m.generatorService.generateSql.mockImplementation(() => {
      round += 1;
      return asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: { success: true, sql: `SELECT * FROM t${round}` },
        },
      ]);
    });
    m.generatorService.generateIntentCheck.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: true,
            pass: false,
            reason: '问题问的是 A 表，SQL 查询了 B 表',
            error: false,
          },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // round 0 rejected → one retry → round 1 rejected → budget spent.
    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(2);
    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
    const retry = events.find((e) => e.type === 'sql-retry');
    expect(retry?.data).toMatchObject({
      stage: 'intent',
      round: 1,
      max_rounds: 1,
    });
    const err = events.find((e) => e.type === 'error');
    expect(String(err?.data.content)).toContain('已重试 1 轮仍失败');
    expect(String(err?.data.content)).toContain('问题问的是 A 表');
    // The retry round carried the rejected SQL + intent reason back to the LLM.
    const retryCtx = JSON.stringify(
      m.generatorService.generateSql.mock.calls[1][0],
    );
    expect(retryCtx).toContain('SELECT * FROM t1');
    expect(retryCtx).toContain('问题问的是 A 表');
    expect(retryCtx).toContain('intent');
  });

  it('fails open on an unusable verdict', async () => {
    const m = makeService();
    happyMocks(m);
    withIntent(m, 4);
    m.generatorService.generateIntentCheck.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: { success: false, pass: false, reason: '', error: true },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(m.generatorService.generateSql).toHaveBeenCalledTimes(1);
    expect(m.datasourceService.execSql).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
});

describe('ChatService runCore deep arms (sql result shapes / clarify budget / metrics)', () => {
  it('fails with sqlGenNoResult when the result event carries null data', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([{ type: 'result', data: null }]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL 生成未返回结果',
    );
  });

  it('fails with sqlGenFailed when success is false (no clarify request)', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: false,
            sql: '',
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

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL 生成失败',
    );
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          error: true,
          operate: 'GENERATE_SQL',
        }),
      }),
    );
  });

  it('fails with sqlEmpty when success is true but the SQL text is empty', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: true,
            sql: '',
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

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL 为空',
    );
    expect(m.datasourceService.execSql).not.toHaveBeenCalled();
  });

  it('falls back to sqlSafetyFailed when a violation carries no reason', async () => {
    const m = makeService();
    happyMocks(m);
    retryRounds(m, 0);
    m.sqlSafety.validate.mockReturnValue({ ok: false, tables: [] });

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'SQL 安全校验失败',
    );
  });

  it('need_clarify on a spent round budget fails honestly instead of re-asking', async () => {
    const m = makeService();
    happyMocks(m);
    // The record already paused once (clarifyRound 1) and clarify.max_rounds
    // defaults to 1 → rounds >= max → the re-ask cannot happen.
    m.prisma.chatRecord.create.mockResolvedValue({
      id: 100,
      chatId: 1,
      oid: 1,
      question: '查询',
      clarifyRound: 1,
    });
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: false,
            needClarify: true,
            reason: '还差订单表',
            sql: '',
            tables: ['orders'],
            chartType: '',
            brief: '',
          },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '当前选定的表不足以回答该问题，请调整所选表后重试',
    );
    expect(types(events)).not.toContain('clarify');
    // The LLM call itself succeeded — endLog (clean), not triggerLogError.
    expect(m.prisma.chatLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ reasoningContent: null }),
      }),
    );
  });

  it('need_clarify with a non-array tables field suggests nothing', async () => {
    const m = makeService();
    happyMocks(m);
    m.generatorService.generateSql.mockReturnValue(
      asyncFrom<LlmGenEvent>([
        {
          type: 'result',
          data: {
            success: false,
            needClarify: true,
            reason: '缺少字段',
            sql: '',
            tables: 'not-an-array',
            chartType: '',
            brief: '',
          },
        },
      ]),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    const clarify = events.find((e) => e.type === 'clarify');
    expect(clarify).toBeDefined();
    expect(clarify!.data.suggested_table_ids).toBeUndefined();
    expect(clarify!.data.reason).toBe('缺少字段');
  });

  it('need_clarify suggests only the matched tables when the stuffed set exceeds max_select', async () => {
    const m = makeService();
    happyMocks(m);
    // max_select 1 while TWO tables get stuffed → the stuffed set cannot be
    // represented in the suggestion → only the LLM-named table is suggested.
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'clarify.max_select', value: '1' },
      { name: 'semantic.enabled', value: 'false' },
    ]);
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [],
      tables: [
        { id: 1, tableName: 'users', checked: true, fields: [] },
        { id: 2, tableName: 'orders', checked: true, fields: [] },
      ],
    });
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
      { id: 2, tableName: 'orders', checked: true },
    ]);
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

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查数据')),
    );

    const clarify = events.find((e) => e.type === 'clarify');
    expect(clarify).toBeDefined();
    // stuffed {1,2} > max_select 1 → suggestion collapses to matched [2].
    expect(clarify!.data.suggested_table_ids).toEqual([2]);
    expect(clarify!.data.max_select).toBe(1);
  });

  it('injects matched metric text and force-stuffs its checked atomic tables', async () => {
    const m = makeService();
    happyMocks(m);
    m.metricService.matchDefinitions.mockResolvedValue({
      text: '<metric_definitions>订单量口径</metric_definitions>',
      // 'users' already recalled; 'orders' gets force-stuffed; 'ghost' is not
      // a table in the datasource and must be ignored.
      atomicTableNames: ['users', 'orders', 'ghost'],
      matched: 2,
    });
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [],
      tables: [
        { id: 1, tableName: 'users', checked: true, fields: [] },
        { id: 2, tableName: 'orders', checked: true, fields: [] },
        { id: 3, tableName: 'logs', checked: false, fields: [] },
      ],
    });
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查订单量')));

    // The matcher receives the turn's KEYWORD SET (default extraction:
    // 用户,订单), never the raw question — exact-keyword matching is its job.
    expect(m.metricService.matchDefinitions).toHaveBeenCalledWith(
      1,
      new Set(['用户', '订单']),
      5,
    );
    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls.at(
      -1,
    )![0] as {
      tableIds?: number[];
      metrics?: string;
    };
    expect(sqlCtx.metrics).toBe(
      '<metric_definitions>订单量口径</metric_definitions>',
    );
    // orders (2) appended after the recalled users (1).
    expect(sqlCtx.tableIds).toEqual([1, 2]);
  });

  it('injects naming rules and skips the metric matcher when metric is disabled', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'metric.enabled', value: 'false' },
    ]);
    m.standardService.namingTemplateFor.mockResolvedValue(
      '<naming_rules>标准</naming_rules>',
    );

    await run(1, () => collect(m.service.runPipeline(1, '查订单')));

    expect(m.metricService.matchDefinitions).not.toHaveBeenCalled();
    expect(m.standardService.namingTemplateFor).toHaveBeenCalledWith(
      expect.any(Set),
      5,
    );
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({
        namingRules: '<naming_rules>标准</naming_rules>',
      }),
    );
  });

  it('naming terms = the turn keywords plus the STUFFED schema metadata', async () => {
    const m = makeService();
    happyMocks(m);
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
          fields: [
            {
              fieldName: 'id',
              fieldComment: null,
              customComment: '用户ID',
              checked: true,
            },
            // hidden from the LLM → not offered as a naming term
            {
              fieldName: 'pwd',
              fieldComment: '密码',
              customComment: null,
              checked: false,
            },
          ],
        },
        // recalled away → not stuffed → its metadata is not offered either
        {
          id: 2,
          tableName: 'logs',
          tableComment: '日志',
          customComment: null,
          checked: true,
          fields: [],
        },
      ],
    });
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查订单')));

    // default extraction 用户,订单 + names and EFFECTIVE comments (custom
    // wins) of the stuffed table's checked fields, all lowercased
    expect(m.standardService.namingTemplateFor).toHaveBeenCalledWith(
      new Set(['用户', '订单', 'users', '用户表', 'id', '用户id']),
      5,
    );
  });

  it('skips the whole metric/naming block when both are disabled', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.systemVariable.findMany.mockResolvedValue([
      { name: 'metric.enabled', value: 'false' },
      { name: 'naming.enabled', value: 'false' },
    ]);

    await run(1, () => collect(m.service.runPipeline(1, '查订单')));

    expect(m.metricService.matchDefinitions).not.toHaveBeenCalled();
    expect(m.standardService.namingTemplateFor).not.toHaveBeenCalled();
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ metrics: '', namingRules: '' }),
    );
  });

  it('a metric dictionary failure degrades to no injection (pipeline succeeds)', async () => {
    const m = makeService();
    happyMocks(m);
    m.metricService.matchDefinitions.mockRejectedValue(
      new Error('metric db down'),
    );

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查订单')),
    );

    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('error');
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ metrics: '' }),
    );
  });

  it('drops recall ids that resolve to no table or an unchecked table', async () => {
    const m = makeService();
    happyMocks(m);
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [],
      tables: [
        { id: 1, tableName: 'users', checked: true, fields: [] },
        { id: 2, tableName: 'logs', checked: false, fields: [] },
      ],
    });
    // 99 does not exist in the datasource; 2 exists but is unchecked.
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 99, tableName: 'ghost', checked: true },
      { id: 2, tableName: 'logs', checked: false },
    ]);

    const events = await run(1, () =>
      collect(m.service.runPipeline(1, '查询')),
    );

    // Neither id can be stuffed into a schema; the turn still completes.
    expect(types(events)).toContain('finish');
    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls.at(
      -1,
    )![0] as {
      tableIds?: number[];
    };
    expect(sqlCtx.tableIds).toEqual([99, 2]);
  });

  it('rule-2 narrowing keeps explicitly named/comment-mentioned tables', async () => {
    const m = makeService();
    happyMocks(m);
    // Rule 2 only engages below the recall width — pin the cap to 1.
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
        {
          id: 2,
          tableName: 'orders',
          tableComment: '订单表',
          customComment: null,
          checked: true,
          fields: [],
        },
        // No comments at all → the requiredIds comment fallback hits ''.
        {
          id: 4,
          tableName: 'stats',
          tableComment: null,
          customComment: null,
          checked: true,
          fields: [],
        },
      ],
    });
    // 4 candidates > semantic.max_tables 1 → rule 2 engages. id 99 is not in
    // the datasource (the "table missing" requiredIds arm).
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
      { id: 2, tableName: 'orders', checked: true },
      { id: 4, tableName: 'stats', checked: true },
      { id: 99, tableName: 'ghost', checked: true },
    ]);
    m.semanticService.effectiveAnnotations.mockResolvedValue({
      tableMeanings: { users: '用户主表', orders: '订单主表', stats: '统计表' },
      fieldNotes: {},
    });

    // The question names `users` explicitly and mentions the orders COMMENT.
    await run(1, () =>
      collect(m.service.runPipeline(1, '统计users和订单表的数量')),
    );

    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls.at(
      -1,
    )![0] as {
      tableIds?: number[];
    };
    // Both explicitly carried tables survive the semantic cap; ghost (99) is
    // not in the datasource so it can never be required.
    expect(sqlCtx.tableIds).toEqual([1, 2]);
  });

  it('rule 2 does NOT narrow at the default cap (a set at the cap ≤ 3)', async () => {
    const m = makeService();
    happyMocks(m);
    const table = (id: number, tableName: string) => ({
      id,
      tableName,
      tableComment: null,
      customComment: null,
      checked: true,
      fields: [],
    });
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [],
      tables: [table(1, 'users'), table(2, 'orders'), table(3, 'products')],
    });
    m.datasourceService.recallTables.mockResolvedValue([
      { id: 1, tableName: 'users', checked: true },
      { id: 2, tableName: 'orders', checked: true },
      { id: 3, tableName: 'products', checked: true },
    ]);
    // only ONE candidate has a meaning — enough to narrow under the old cap
    m.semanticService.effectiveAnnotations.mockResolvedValue({
      tableMeanings: { users: '用户主表' },
      fieldNotes: {},
    });

    // the question names `users` → the clarify gate stays closed
    await run(1, () => collect(m.service.runPipeline(1, '统计users的数量')));

    // No pre-gate candidate load: the only semantic read is the final
    // decoration, and every recalled table stays stuffed.
    expect(m.semanticService.effectiveAnnotations).toHaveBeenCalledTimes(1);
    expect(m.semanticService.effectiveAnnotations).toHaveBeenCalledWith(1, [
      'users',
      'orders',
      'products',
    ]);
    const sqlCtx = m.aiQuestionService.buildSqlContext.mock.calls.at(
      -1,
    )![0] as { tableIds?: number[] };
    expect(sqlCtx.tableIds).toEqual([1, 2, 3]);
  });
});
