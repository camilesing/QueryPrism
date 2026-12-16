// ChatService unit-test harness, shared by the six chat.service*.spec.ts
// files (pipeline / sql-retry / clarify / permission-audit / chart-analysis /
// records-errors). makeService() builds the service with every dependency
// replaced by a jest.fn() bag; seedHappyDbRows() / wireHappyStubs() carry the
// happy-path data and behaviour so each spec only states its own given /
// when / then.
//
// Known limitation: a mock bag, not a fake database (see prisma-mock.ts).
// makeService() wires defaults for the uid-1 'tester' identity: the
// row-permission filter is bypassed, there is no quota subject, and no
// semantic annotations — tests override per case.
import { ChatService } from '../chat/chat.service';
import { asyncFrom } from './async-iterable';
import { asPrisma, createPrismaMock } from './prisma-mock';
import { configFrom } from './config-mock';
import { aChatRecordRow, aChatRow } from './fixtures/rows';
import type { DatasourceService } from '../datasource/datasource.service';
import type { AiQuestionService } from '../llm/ai-question.service';
import type { GeneratorService, LlmGenEvent } from '../llm/generator.service';
import type { SqlSafetyService } from '../chat/sql-safety.service';
import type { RowPermissionService } from '../permission/row-permission.service';
import type { AuditService } from '../audit/audit.service';
import type { ChatSseEvent } from '../chat/chat-sse-event';

/** Mock shapes — every referenced method is redeclared as `jest.Mock` so
 *  expect(...).toHaveBeenCalledWith / .mockResolvedValue stay typed. (jest.
 *  Mocked<T> is shallow and leaves real method types that trip unbound-method
 *  when referenced — this explicit Omit+redeclare is the codebase pattern, see
 *  ai-question.service.spec.ts.) */
type DatasourceServiceMock = Omit<
  DatasourceService,
  'findAll' | 'findOne' | 'execSql' | 'recallTables'
> & {
  findAll: jest.Mock;
  findOne: jest.Mock;
  execSql: jest.Mock;
  recallTables: jest.Mock;
};

type AiQuestionServiceMock = Omit<
  AiQuestionService,
  | 'buildSqlContext'
  | 'buildForResult'
  | 'buildForSelectDatasource'
  | 'buildFilterContext'
  | 'buildForKeywords'
> & {
  buildSqlContext: jest.Mock;
  buildForResult: jest.Mock;
  buildForSelectDatasource: jest.Mock;
  buildFilterContext: jest.Mock;
  buildForKeywords: jest.Mock;
};

type RowPermissionServiceMock = Omit<
  RowPermissionService,
  'isNormalUser' | 'getRowFilters' | 'getColumnPermissions'
> & {
  isNormalUser: jest.Mock;
  getRowFilters: jest.Mock;
  getColumnPermissions: jest.Mock;
};

export function makeService() {
  // Interactive transactions run the callback against this same mock, so
  // tx.* calls are asserted through the normal chat/chatRecord mocks.
  const prisma = createPrismaMock({
    chat: [
      'findFirst',
      'create',
      'update',
      'count',
      'findMany',
      'delete',
      'deleteMany',
    ],
    chatRecord: ['create', 'update', 'updateMany', 'findFirst', 'findMany'],
    chatLog: ['create', 'update', 'updateMany'],
    dsRecommendedProblem: ['findMany'],
    systemVariable: ['findMany'],
  });
  // 9e6070e8 task snapshots: no saved embedding.* rows → env defaults
  prisma.systemVariable.findMany.mockResolvedValue([]);

  const datasourceService = {
    findAll: jest.fn(),
    findOne: jest.fn(),
    execSql: jest.fn(),
    recallTables: jest.fn(),
  } as unknown as DatasourceServiceMock;

  const aiQuestionService = {
    buildSqlContext: jest.fn(),
    buildForResult: jest.fn(),
    buildForSelectDatasource: jest.fn(),
    buildFilterContext: jest.fn(),
    buildForKeywords: jest.fn().mockReturnValue({}),
  } as unknown as AiQuestionServiceMock;

  const generatorService = {
    selectDatasource: jest.fn(),
    generateSql: jest.fn(),
    generateChart: jest.fn(),
    generateAnalysis: jest.fn(),
    generatePredict: jest.fn(),
    generateGuessQuestion: jest.fn(),
    generateFilter: jest.fn(),
    generateIntentCheck: jest.fn(),
    extractKeywords: jest.fn(),
  };

  // RowPermissionService — isNormalUser defaults false so the happy-path
  // admin (test user id=1) bypasses the filter step (getRowFilters never
  // called). Per-test overrides flip isNormalUser→true + seed getRowFilters.
  // getColumnPermissions defaults to an empty deny list (no column rules).
  const rowPermissionService = {
    isNormalUser: jest.fn(() => false),
    getRowFilters: jest.fn().mockResolvedValue([]),
    getColumnPermissions: jest.fn().mockResolvedValue([]),
  } as unknown as RowPermissionServiceMock;

  const sqlSafety = {
    validate: jest.fn(),
    extractTableNames: jest.fn().mockReturnValue([]),
  };
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
  };
  const config = configFrom({
    'chat.chatLimit': 20,
    'chat.limitRows': 500,
    'chat.historyRoundCount': 3,
  });

  // MetaDataImprove M7: no subject in unit context → budget checks skipped.
  // Tests that exercise charging override currentSubject and assert these.
  const quota = {
    currentSubject: jest.fn().mockReturnValue(null),
    assertUnderBudget: jest.fn().mockResolvedValue(undefined),
    reserveChars: jest.fn().mockResolvedValue(undefined),
    chargeChars: jest.fn().mockResolvedValue(undefined),
  };

  // MetaDataImprove M2: no effective semantics by default (empty maps →
  // rule 2 never narrows; individual tests override per-case). Alias
  // expansion is identity by default — per-test overrides simulate aliases.
  const semanticService = {
    effectiveAnnotations: jest
      .fn()
      .mockResolvedValue({ tableMeanings: {}, fieldNotes: {} }),
    expandKeywordsByAliases: jest.fn((k: string) => Promise.resolve(k)),
  };

  // MetaDataImprove M4: no metric/naming matches by default (empty text →
  // no injection; individual tests override per-case).
  const metricService = {
    matchDefinitions: jest
      .fn()
      .mockResolvedValue({ text: '', atomicTableNames: [], matched: 0 }),
  };
  const standardService = {
    namingTemplateFor: jest.fn().mockResolvedValue(''),
  };

  const service = new ChatService(
    asPrisma(prisma),
    datasourceService as unknown as DatasourceService,
    aiQuestionService as unknown as AiQuestionService,
    generatorService as unknown as GeneratorService,
    sqlSafety as unknown as SqlSafetyService,
    rowPermissionService as unknown as RowPermissionService,
    semanticService as never,
    metricService as never,
    standardService as never,
    audit as unknown as AuditService,
    config,
    // MetaDataImprove M7: no subject in unit context → budget checks skipped.
    quota as never,
  );
  return {
    service,
    prisma,
    datasourceService,
    aiQuestionService,
    generatorService,
    rowPermissionService,
    sqlSafety,
    audit,
    config,
    semanticService,
    quota,
    metricService,
    standardService,
  };
}

export type ChatServiceHarness = ReturnType<typeof makeService>;

/**
 * Happy-path DATA: the rows the database (and the datasource lookup) returns
 * for a chat that already has a sqlite datasource. Behaviour lives in
 * wireHappyStubs(); call both via happyMocks().
 */
export function seedHappyDbRows(m: ChatServiceHarness) {
  m.prisma.chat.findFirst.mockResolvedValue(
    aChatRow({
      // Pre-cached so the fire-and-forget generateAndCacheGuessQuestions
      // no-ops (deterministic: it won't call chat.update for
      // recommendedQuestion).
      recommendedQuestion: ['已缓存推荐'],
    }),
  );
  m.prisma.chat.update.mockResolvedValue({ id: 1 });
  m.prisma.chatRecord.create.mockResolvedValue(aChatRecordRow());
  m.prisma.chatRecord.update.mockResolvedValue({
    id: 100,
    clarifyRound: 1,
  });
  // Clarify answers claim the pending row; the default matches the happy path.
  m.prisma.chatRecord.updateMany.mockResolvedValue({ count: 1 });
  m.prisma.chatRecord.findMany.mockResolvedValue([]); // no prior history
  m.prisma.chatLog.create.mockResolvedValue({ id: 1 });
  m.prisma.chatLog.update.mockResolvedValue({ id: 1 });
  // Record-level crash bulk-update path.
  m.prisma.chatLog.updateMany.mockResolvedValue({ count: 0 });
  m.datasourceService.findOne.mockResolvedValue({
    id: 1,
    name: 'main',
    type: 'sqlite',
    tables: [{ id: 1, tableName: 'users', checked: true, fields: [] }],
  });
  m.prisma.dsRecommendedProblem.findMany.mockResolvedValue([
    { id: 1, question: '示例问题' },
  ]);
}

/**
 * Happy-path BEHAVIOUR: what the dependency stubs answer along the pipeline
 * (SQL → validation → execution → chart / analysis / predict / guess).
 */
export function wireHappyStubs(m: ChatServiceHarness) {
  m.datasourceService.recallTables.mockResolvedValue([]); // → tableIds undefined
  m.aiQuestionService.buildSqlContext.mockResolvedValue({ engine: 'SQLite' });
  m.aiQuestionService.buildForResult.mockResolvedValue({ engine: 'SQLite' });
  m.generatorService.generateSql.mockReturnValue(
    asyncFrom<LlmGenEvent>([
      { type: 'reasoning', delta: 'thinking' },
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
  m.sqlSafety.validate.mockReturnValue({ ok: true, tables: ['users'] });
  m.datasourceService.execSql.mockResolvedValue({
    columns: ['id', 'name'],
    rows: [[1, '张三']],
  });
  // 3fd6fa86: the keyword-extraction pre-step streams a plain-text answer
  // (comma-separated keywords; never JSON).
  m.generatorService.extractKeywords.mockReturnValue(
    asyncFrom<LlmGenEvent>([
      { type: 'messages', messages: [] },
      { type: 'content', delta: '用户,订单' },
      { type: 'result', data: { keywords: '用户,订单' } },
    ]),
  );
  m.generatorService.generateChart.mockReturnValue(
    asyncFrom<LlmGenEvent>([
      { type: 'reasoning', delta: 'charting' },
      {
        type: 'result',
        data: {
          chartType: 'bar',
          config: { xField: 'id', yField: 'name' },
        },
      },
    ]),
  );
  // Phase 5b generators (used by analysis/predict/guess; seeded here so any
  // fire-and-forget guess call resolves instead of throwing on an unmocked fn).
  m.generatorService.generateAnalysis.mockReturnValue(
    asyncFrom<LlmGenEvent>([
      { type: 'reasoning', delta: '分析中' },
      { type: 'content', delta: '这是分析' },
      { type: 'result', data: { analysis: '这是分析' } },
    ]),
  );
  m.generatorService.generatePredict.mockReturnValue(
    asyncFrom<LlmGenEvent>([
      { type: 'reasoning', delta: '预测中' },
      // The real generator streams the JSON envelope as content deltas —
      // runPredict must accumulate it WITHOUT forwarding it to the client.
      {
        type: 'content',
        delta:
          '{"predict":"上升趋势","predict_data":[{"label":"x","value":1}]}',
      },
      {
        type: 'result',
        data: { predict: '上升趋势', predictData: [{ label: 'x', value: 1 }] },
      },
    ]),
  );
  m.generatorService.generateGuessQuestion.mockReturnValue(
    asyncFrom<LlmGenEvent>([
      { type: 'result', data: { questions: ['推荐1'] } },
    ]),
  );
  // generateFilter default — admin bypass means it's never called on
  // the happy path, but seed it so an unmocked filter test doesn't throw.
  m.generatorService.generateFilter.mockReturnValue(
    asyncFrom<LlmGenEvent>([
      {
        type: 'result',
        data: { success: true, sql: 'SELECT * FROM users WHERE 1=1' },
      },
    ]),
  );
  m.aiQuestionService.buildFilterContext.mockResolvedValue({
    engine: 'SQLite',
  });
  // extractTableNames returns the SQL's tables (happy path: users).
  m.sqlSafety.extractTableNames.mockReturnValue(['users']);
}

/** Wire every mock to the happy path (chat already has a sqlite datasource). */
export function happyMocks(m: ChatServiceHarness) {
  seedHappyDbRows(m);
  wireHappyStubs(m);
}

/** SQL retry loop: pin the regeneration budget for one test (a saved
 *  parameter row beats the env default). 0 = a rejected SQL fails the record
 *  immediately, the pre-retry behavior the stage-message tests assert. */
export function retryRounds(m: ChatServiceHarness, rounds: number): void {
  m.prisma.systemVariable.findMany.mockResolvedValue([
    { name: 'retry.max_rounds', value: String(rounds) },
  ]);
}

/** Pending clarify fixture for resume-claim tests; `round` mirrors the
 *  committed clarifyRound the answer token must match. */
export function pendingClarifyRecord(round = 1) {
  return {
    id: 100,
    chatId: 1,
    oid: 1,
    createBy: 1,
    question: '统计一下',
    clarify: {
      record_id: 100,
      round,
      question: '统计一下',
      max_select: 3,
      candidates: [{ table_id: 1, table_name: 'users', comment: '' }],
    },
    clarifyStatus: 'pending',
    clarifyRound: round,
  };
}

/** An executed record (SQL + result already stored) — the input shape of
 *  analysis / predict / record-read paths. */
export function sourceRecord(extra: Record<string, unknown> = {}) {
  return {
    id: 100,
    chatId: 1,
    oid: 1,
    question: '查询所有用户',
    sql: 'SELECT * FROM users',
    sqlExecResult: { columns: ['id', 'name'], rows: [[1, '张三']] },
    ...extra,
  };
}

/** Let fire-and-forget promises (audit writes, guess-question warmer) settle. */
export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Comma-joined SSE event types — the shorthand most specs assert on. */
export const types = (events: ChatSseEvent[]): string =>
  events.map((e) => e.type).join(',');
