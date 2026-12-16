// Chat SSE gate ids (e2e) — a fake generate_sql first writes a mutating
// statement, which the REAL SqlSafetyService rejects. The rejected round must
// come back as a `sql-retry` frame carrying the registered `gate_id`, the
// failed round's own ChatLog row must keep the same gate on `detail`, the
// execution-details API must surface it, and the corrected second round must
// succeed. A clean first round emits no retry and stamps no gate. A SQL that
// contradicts the intent the model declared is rejected the same way.
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/database/prisma.service';
import { DatasourceService } from './../src/datasource/datasource.service';
import {
  GeneratorService,
  renderCurrentDatetime,
} from './../src/llm/generator.service';
import { PromptService } from './../src/llm/prompt.service';
import type { LlmGenEvent } from './../src/llm/generator.service';
import { TOKEN_HEADER, type ApiEnvelope } from './helpers/e2e-app';
import { SEED } from './helpers/seed';

const GOOD_SQL = 'SELECT id FROM users LIMIT 1000';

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

/** One scripted generate_sql result; `intent` is the model's declaration. */
interface ScriptedSql {
  sql: string;
  intent?: { top_n: number };
}

// Object-form async iterable so ESLint's require-await stays quiet.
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

/** `data:<json>\n\n` frames with `type` merged into the JSON top-level. */
function sseFrames(text: string): SseFrame[] {
  return text
    .split('\n\n')
    .map((raw) => raw.replace(/^data:/, '').trim())
    .filter((raw) => raw.startsWith('{'))
    .map((raw) => JSON.parse(raw) as SseFrame);
}

describe('Chat SSE gate ids (e2e)', () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let prisma: PrismaService;
  // What the fake generate_sql returns, one entry per round; the last one
  // repeats.
  let sqlScript: ScriptedSql[];
  // The ctx the fake generate_sql last received (the timezone test reads it).
  let sqlCtx: { timezone?: string } | undefined;

  beforeEach(async () => {
    sqlScript = [];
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
        generateSql: (ctx: { timezone?: string }) => {
          sqlCtx = ctx;
          const { sql, intent } = sqlScript[0] ?? { sql: GOOD_SQL };
          sqlScript.shift();
          return asyncFrom<LlmGenEvent>([
            {
              type: 'result',
              data: {
                success: true,
                sql,
                ...(intent && { intent }),
                tables: ['users'],
                chartType: 'table',
                brief: 'gate id brief',
              },
            },
          ]);
        },
        generateFilter: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { success: true, sql: GOOD_SQL } },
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
      // The REAL SqlSafetyService stays in the graph on purpose: the test
      // needs a real rejection (`DELETE` is not a read-only query).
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
                tableName: 'users',
                checked: true,
                fields: [{ id: 10, fieldName: 'id' }],
              },
            ],
          }),
        getMSchema: () => Promise.resolve('MS-SCHEMA'),
        previewTable: () =>
          Promise.resolve({ columns: ['id'], rows: [{ id: 1 }] }),
        execSql: () => Promise.resolve({ columns: ['id'], rows: [[1]] }),
        recallTables: () => Promise.resolve([]),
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
    await app.close();
  });

  /** Ask one question. The caller runs `cleanup()` once it is done with the
   *  record — deleting the chat cascades its log rows. */
  async function ask(question: string): Promise<{
    frames: SseFrame[];
    recordId: number;
    cleanup: () => Promise<unknown>;
  }> {
    const start = await request(app.getHttpServer())
      .post('/api/v1/chat/start')
      .set(TOKEN_HEADER, adminToken)
      .send({ datasource: SEED.defaultDatasource.id });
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
    expect(res.status).toBe(200);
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

  /** Log rows of the rejected SQL rounds (other failed steps carry no gate). */
  async function rejectedRounds(recordId: number) {
    const rows = await prisma.chatLog.findMany({
      where: { chatRecordId: recordId, error: true },
      orderBy: { id: 'asc' },
    });
    return rows.filter((r) => r.detail !== null);
  }

  /** The retry frame and the corrected SQL that follows it. */
  function retryOf(frames: SseFrame[]) {
    const retry = frames.find((f) => f.type === 'sql-retry');
    const sqlFrames = frames.filter((f) => f.type === 'sql');
    const lastSql = sqlFrames[sqlFrames.length - 1];
    return { retry, lastSql };
  }

  it('names the gate on the retry frame, on the failed log row and in the execution details', async () => {
    sqlScript = [{ sql: 'DELETE FROM users' }];
    const { frames, recordId, cleanup } = await ask('查询用户');
    try {
      const { retry, lastSql } = retryOf(frames);
      expect(retry?.stage).toBe('safety');
      expect(retry?.gate_id).toBe('safety_read_only');
      expect(retry?.round).toBe(1);
      // The retry re-emits the corrected SQL and the run finishes cleanly.
      expect(lastSql?.content).toContain('SELECT id FROM users');
      expect(frames.some((f) => f.type === 'error')).toBe(false);

      // The failed round's own ChatLog row keeps the gate on `detail`.
      const failed = await rejectedRounds(recordId);
      expect(failed).toHaveLength(1);
      expect(failed[0].operate).toBe('GENERATE_SQL');
      expect(failed[0].detail).toMatchObject({
        gate_id: 'safety_read_only',
        stage: 'safety',
      });
      expect(
        String((failed[0].detail as { error: string }).error).length,
      ).toBeGreaterThan(0);

      // …and the execution-details API surfaces it to the frontend.
      const failedSteps = (await logSteps(recordId)).filter(
        (s) => s.gate_id !== null,
      );
      expect(failedSteps).toHaveLength(1);
      expect(failedSteps[0].gate_id).toBe('safety_read_only');
      expect(failedSteps[0].gate_error?.length).toBeGreaterThan(0);
    } finally {
      await cleanup();
    }
  });

  it('rejects a SQL that contradicts the intent the model declared', async () => {
    // Declared row cap 10, but the SQL returns up to 500 rows.
    sqlScript = [
      { sql: 'SELECT id FROM users LIMIT 500', intent: { top_n: 10 } },
    ];
    const { frames, recordId, cleanup } = await ask('查询用户');
    try {
      const { retry, lastSql } = retryOf(frames);
      expect(retry?.stage).toBe('intent');
      expect(retry?.gate_id).toBe('intent_declared');
      expect(retry?.round).toBe(1);
      expect(retry?.error).toContain('10');
      expect(lastSql?.content).toBe(GOOD_SQL);
      expect(frames.some((f) => f.type === 'error')).toBe(false);

      const failed = await rejectedRounds(recordId);
      expect(failed).toHaveLength(1);
      expect(failed[0].detail).toMatchObject({
        gate_id: 'intent_declared',
        stage: 'intent',
      });
      const gated = (await logSteps(recordId)).filter(
        (s) => s.gate_id !== null,
      );
      expect(gated.map((s) => s.gate_id)).toEqual(['intent_declared']);
    } finally {
      await cleanup();
    }
  });

  it('stamps no gate when the SQL matches its declaration', async () => {
    sqlScript = [{ sql: GOOD_SQL, intent: { top_n: 1000 } }];
    const { frames, recordId, cleanup } = await ask('查询用户');
    try {
      expect(frames.some((f) => f.type === 'sql-retry')).toBe(false);
      expect(await rejectedRounds(recordId)).toEqual([]);
      const steps = await logSteps(recordId);
      expect(steps.length).toBeGreaterThan(0);
      expect(steps.every((s) => s.gate_id === null)).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('feeds the saved llm.timezone into the generate_sql context and the prompt', async () => {
    // Saved SystemVariable > env > default: the admin API stores the zone.
    const saved = await request(app.getHttpServer())
      .post('/api/v1/system/parameter')
      .set(TOKEN_HEADER, adminToken)
      .field(
        'data',
        JSON.stringify([{ pkey: 'llm.timezone', pval: 'Asia/Shanghai' }]),
      );
    expect(saved.status).toBeLessThan(300);
    const run = await ask('查询用户');
    try {
      expect(sqlCtx?.timezone).toBe('Asia/Shanghai');
      // The generator renders {current_datetime} from that ctx value, so the
      // assembled prompt states the time in the saved zone.
      const rendered = app.get(PromptService).render('generate_sql', {
        current_datetime: renderCurrentDatetime(new Date(), sqlCtx?.timezone),
      });
      expect(rendered).toContain('## Current Time');
      expect(rendered).toMatch(
        /\d{4}-\d{2}-\d{2} \(\w{3}\) \d{2}:\d{2}, UTC\+08:00/,
      );
    } finally {
      await run.cleanup();
      await prisma.systemVariable.deleteMany({
        where: { name: 'llm.timezone' },
      });
    }
  });
});
