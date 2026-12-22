// Chat SSE join fan-out gate (e2e) — semantic-layer plan M4. With
// `fanout_check.enabled` ON, an aggregate SQL that JOINs two non-key columns
// whose samples both show duplicate values is rejected: a `sql-retry` frame
// carrying the registered `gate_id`, the LLM feedback naming the join and the
// fix, the failed round's own ChatLog row keeping the gate on `detail`, the
// execution-details API surfacing it, and the corrected (key-joined) second
// round succeeding. A key-joined or non-aggregate SQL is never rejected, and
// with the parameter OFF (the default) the same SQL runs untouched.
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/database/prisma.service';
import { DatasourceService } from './../src/datasource/datasource.service';
import { GeneratorService } from './../src/llm/generator.service';
import type { LlmGenEvent } from './../src/llm/generator.service';
import { TOKEN_HEADER, type ApiEnvelope } from './helpers/e2e-app';
import { SEED } from './helpers/seed';

// orders.region and customers.code both repeat in the samples → fan-out.
const BAD_SQL =
  'SELECT COUNT(*) FROM orders o JOIN customers c ON o.region = c.code';
// key-joined (both PK) and non-aggregate variants are never rejected
const KEY_SQL = 'SELECT COUNT(*) FROM orders o JOIN customers c ON o.id = c.id';
const PLAIN_SQL =
  'SELECT o.id FROM orders o JOIN customers c ON o.region = c.code';

/** Column order = the tables' Field order: [id, customer_id, region] / [id, code]. */
const SAMPLES: Record<string, unknown[][]> = {
  orders: Array.from({ length: 6 }, (_, i) => [
    i + 1,
    1,
    i % 2 === 0 ? 'east' : 'west',
  ]),
  customers: [
    [1, 'c1'],
    [2, 'c1'],
    [3, 'c2'],
    [4, 'c2'],
    [5, 'c1'],
    [6, 'c2'],
  ],
};

interface ChatInfo {
  id: number;
}
interface SseFrame {
  type: string;
  [key: string]: unknown;
}
interface LogStep {
  operate_key: string | null;
  error: boolean | null;
  gate_id: string | null;
  gate_error: string | null;
}

function asyncFrom<T>(items: readonly T[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<T> => {
      let i = 0;
      return {
        next: () =>
          i >= items.length
            ? Promise.resolve({ done: true as const, value: undefined })
            : Promise.resolve({ done: false as const, value: items[i++] }),
      };
    },
  };
}

function sseFrames(text: string): SseFrame[] {
  return text
    .split('\n\n')
    .map((raw) => raw.replace(/^data:/, '').trim())
    .filter((raw) => raw.startsWith('{'))
    .map((raw) => JSON.parse(raw) as SseFrame);
}

describe('Chat SSE join fan-out gate (e2e)', () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let prisma: PrismaService;
  let sqlScript: string[];
  let sqlCtx: { sqlFeedback?: string } | undefined;
  let sampledTables: string[];

  beforeEach(async () => {
    sqlScript = [];
    sqlCtx = undefined;
    sampledTables = [];
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(GeneratorService)
      .useValue({
        selectDatasource: () =>
          asyncFrom<LlmGenEvent>([
            {
              type: 'result',
              data: { datasourceId: SEED.defaultDatasource.id },
            },
          ]),
        generateSql: (ctx: { sqlFeedback?: string }) => {
          sqlCtx = ctx;
          const sql = sqlScript[0] ?? KEY_SQL;
          sqlScript.shift();
          return asyncFrom<LlmGenEvent>([
            {
              type: 'result',
              data: {
                success: true,
                sql,
                tables: ['orders', 'customers'],
                chartType: 'table',
                brief: 'fanout brief',
              },
            },
          ]);
        },
        generateFilter: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { success: true, sql: KEY_SQL } },
          ]),
        generateChart: () =>
          asyncFrom<LlmGenEvent>([
            {
              type: 'result',
              data: { chartType: 'table', config: { type: 'table' } },
            },
          ]),
        generateAnalysis: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { analysis: 'ok' } },
          ]),
        generatePredict: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { predict: '趋势', predictData: [] } },
          ]),
        generateGuessQuestion: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { questions: ['q1'] } },
          ]),
      })
      .overrideProvider(DatasourceService)
      .useValue({
        findAll: () =>
          Promise.resolve([
            { id: 1, name: 'fake-ds', description: null, type: 'mysql' },
          ]),
        findOne: () =>
          Promise.resolve({
            id: 1,
            name: 'fake-ds',
            type: 'mysql',
            tables: [
              {
                id: 1,
                tableName: 'orders',
                checked: true,
                fields: [
                  {
                    id: 10,
                    fieldName: 'id',
                    fieldType: 'INT',
                    isPrimaryKey: true,
                    checked: true,
                  },
                  {
                    id: 11,
                    fieldName: 'customer_id',
                    fieldType: 'INT',
                    isPrimaryKey: false,
                    checked: true,
                  },
                  {
                    id: 12,
                    fieldName: 'region',
                    fieldType: 'TEXT',
                    isPrimaryKey: false,
                    checked: true,
                  },
                ],
              },
              {
                id: 2,
                tableName: 'customers',
                checked: true,
                fields: [
                  {
                    id: 20,
                    fieldName: 'id',
                    fieldType: 'INT',
                    isPrimaryKey: true,
                    checked: true,
                  },
                  {
                    id: 21,
                    fieldName: 'code',
                    fieldType: 'TEXT',
                    isPrimaryKey: false,
                    checked: true,
                  },
                ],
              },
            ],
          }),
        getMSchema: () => Promise.resolve('MS-SCHEMA'),
        previewTable: () =>
          Promise.resolve({ columns: ['id'], rows: [{ id: 1 }] }),
        execSql: () => Promise.resolve({ columns: ['n'], rows: [[1]] }),
        recallTables: () => Promise.resolve([]),
        withConnection: (_id: number, fn: (c: unknown) => unknown) =>
          fn({
            getTableSampleData: (table: string) => {
              sampledTables.push(table);
              return Promise.resolve(SAMPLES[table] ?? null);
            },
          }),
      })
      .compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    prisma = app.get(PrismaService);
    const res = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .send({ username: SEED.admin.account, password: SEED.admin.password });
    expect(res.status).toBe(200);
    adminToken = (res.body as ApiEnvelope<{ access_token: string }>).data
      .access_token;
  });

  afterEach(async () => {
    await prisma.systemVariable.deleteMany({
      where: { name: { in: ['fanout_check.enabled'] } },
    });
    await app.close();
  });

  async function setFanoutCheck(on: boolean): Promise<void> {
    const saved = await request(app.getHttpServer())
      .post('/api/v1/system/parameter')
      .set(TOKEN_HEADER, adminToken)
      .field(
        'data',
        JSON.stringify([{ pkey: 'fanout_check.enabled', pval: String(on) }]),
      );
    expect(saved.status).toBeLessThan(300);
  }

  async function ask(question: string): Promise<{
    frames: SseFrame[];
    recordId: number;
    cleanup: () => Promise<unknown>;
  }> {
    const start = await request(app.getHttpServer())
      .post('/api/v1/chat/start')
      .set(TOKEN_HEADER, adminToken)
      .send({ datasource: SEED.defaultDatasource.id });
    if (start.status !== 200)
      throw new Error(
        `chat/start ${start.status}: ${start.text.slice(0, 300)}`,
      );
    const chatId = (start.body as ApiEnvelope<ChatInfo>).data.id;
    const cleanup = () =>
      request(app.getHttpServer())
        .delete(`/api/v1/chat/${chatId}`)
        .set(TOKEN_HEADER, adminToken)
        .send({ id: chatId });
    const res = await request(app.getHttpServer())
      .post('/api/v1/chat/question')
      .set(TOKEN_HEADER, adminToken)
      .send({ chat_id: chatId, question });
    // surface the body: a non-200 here (a guard, a quota) is otherwise opaque
    if (res.status !== 200)
      throw new Error(`chat/question ${res.status}: ${res.text.slice(0, 300)}`);
    const frames = sseFrames(res.text);
    const idFrame = frames.find((f) => f.type === 'id');
    expect(idFrame).toBeDefined();
    return { frames, recordId: idFrame?.id as number, cleanup };
  }

  async function logSteps(recordId: number): Promise<LogStep[]> {
    const log = await request(app.getHttpServer())
      .get(`/api/v1/chat/record/${recordId}/log`)
      .set(TOKEN_HEADER, adminToken);
    expect(log.status).toBe(200);
    return (log.body as ApiEnvelope<{ steps: LogStep[] }>).data.steps;
  }

  it('with the gate on: rejects a fan-out join, feeds the fix back, succeeds on the key-joined retry', async () => {
    await setFanoutCheck(true);
    sqlScript = [BAD_SQL, KEY_SQL];
    const { frames, recordId, cleanup } = await ask('统计订单客户数');
    try {
      const retry = frames.find((f) => f.type === 'sql-retry');
      expect(retry?.stage).toBe('intent');
      expect(retry?.gate_id).toBe('join_fanout');
      expect(retry?.round).toBe(1);
      // the user-facing text names the offending join
      expect(String(retry?.error)).toContain('orders.region');
      expect(String(retry?.error)).toContain('customers.code');
      const sqlFrames = frames.filter((f) => f.type === 'sql');
      expect(sqlFrames[sqlFrames.length - 1]?.content).toBe(KEY_SQL);
      expect(frames.some((f) => f.type === 'error')).toBe(false);
      // the retry round's generate_sql ctx carried the LLM feedback with the fix
      expect(sqlCtx?.sqlFeedback).toContain('orders.region = customers.code');
      expect(sqlCtx?.sqlFeedback).toContain('inflates the row count');
      // one sample per table across both rounds (PK join on the retry needs none)
      expect(sampledTables.sort()).toEqual(['customers', 'orders']);
      const failed = await prisma.chatLog.findMany({
        where: { chatRecordId: recordId, error: true, detail: { not: null } },
      });
      expect(failed).toHaveLength(1);
      expect(failed[0].detail).toMatchObject({
        gate_id: 'join_fanout',
        stage: 'intent',
      });
      const gated = (await logSteps(recordId)).filter(
        (s) => s.gate_id !== null,
      );
      expect(gated.map((s) => s.gate_id)).toEqual(['join_fanout']);
      expect(gated[0].gate_error).toContain('orders.region');
    } finally {
      await cleanup();
    }
  });

  it('a key-joined aggregate is never rejected and never samples', async () => {
    await setFanoutCheck(true);
    sqlScript = [KEY_SQL];
    const { frames, cleanup } = await ask('统计订单客户数');
    try {
      expect(frames.some((f) => f.type === 'sql-retry')).toBe(false);
      expect(sampledTables).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('a non-aggregate join is never rejected', async () => {
    await setFanoutCheck(true);
    sqlScript = [PLAIN_SQL];
    const { frames, cleanup } = await ask('列出订单区域');
    try {
      expect(frames.some((f) => f.type === 'sql-retry')).toBe(false);
      expect(sampledTables).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('with the gate off (the default) the same SQL runs untouched', async () => {
    sqlScript = [BAD_SQL];
    const { frames, recordId, cleanup } = await ask('统计订单客户数');
    try {
      expect(frames.some((f) => f.type === 'sql-retry')).toBe(false);
      expect(sampledTables).toEqual([]);
      expect((await logSteps(recordId)).every((s) => s.gate_id === null)).toBe(
        true,
      );
    } finally {
      await cleanup();
    }
  });
});
