// Chat SSE filter value domain gate (e2e) — with `domain_check.enabled` ON
// and a cached, complete enum domain on a dimension field, a fake generate_sql
// that filters that field with a value outside the domain is rejected: the
// round is rejected: while a clarify pause is allowed (the default) the run
// pauses AT ONCE with the values card (no retry round — see
// chat-clarify-values.e2e-spec.ts); with clarify OFF the rejection is the
// retry path — a `sql-retry` frame carrying the registered `gate_id`, the LLM
// feedback naming the closest candidates, the failed round's own ChatLog row
// keeping the gate on `detail`, the execution-details API surfacing it, and
// the corrected second round succeeding. With the parameter OFF (the default)
// the same SQL is executed untouched, and a value inside the domain is never
// rejected.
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

const GOOD_SQL = 'SELECT id FROM users LIMIT 1000';
// `users.name` is cached as { alice, bob, carol }: `alicia` is outside it.
const BAD_SQL = "SELECT id FROM users WHERE name = 'alicia'";
const IN_DOMAIN_SQL = "SELECT id FROM users WHERE name = 'alice'";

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

describe('Chat SSE filter value domain gate (e2e)', () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let prisma: PrismaService;
  // What the fake generate_sql returns, one entry per round; the last one
  // repeats.
  let sqlScript: string[];
  // The ctx the fake generate_sql LAST received (the retry round's feedback).
  let sqlCtx: { sqlFeedback?: string } | undefined;
  let semanticRowId: number;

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
        generateSql: (ctx: { sqlFeedback?: string }) => {
          sqlCtx = ctx;
          const sql = sqlScript[0] ?? GOOD_SQL;
          sqlScript.shift();
          return asyncFrom<LlmGenEvent>([
            {
              type: 'result',
              data: {
                success: true,
                sql,
                tables: ['users'],
                chartType: 'table',
                brief: 'domain brief',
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
    // A complete cached domain on a dimension field, visible to every scope.
    const row = await prisma.fieldSemantic.create({
      data: {
        scope: 'GLOBAL',
        oid: SEED.defaultWorkspace.id,
        ownerUid: null,
        datasourceId: SEED.defaultDatasource.id,
        tableName: 'users',
        fieldName: 'name',
        role: 'dimension',
        meaning: 'user name',
        // backfilled only under semantic.enum_max_values → complete
        enumValues: [{ value: 'alice' }, { value: 'bob' }, { value: 'carol' }],
        enabled: true,
      },
    });
    semanticRowId = row.id;
  });

  afterEach(async () => {
    await prisma.fieldSemantic.deleteMany({ where: { id: semanticRowId } });
    await prisma.systemVariable.deleteMany({
      where: { name: { in: ['domain_check.enabled', 'clarify.enabled'] } },
    });
    await app.close();
  });

  /** Opt single tests out of the values pause (the parameters are global). */
  async function setClarify(on: boolean): Promise<void> {
    await prisma.systemVariable.create({
      data: {
        type: 'parameter',
        varType: 'str',
        name: 'clarify.enabled',
        value: String(on),
      },
    });
  }

  async function setDomainCheck(on: boolean): Promise<void> {
    const saved = await request(app.getHttpServer())
      .post('/api/v1/system/parameter')
      .set(TOKEN_HEADER, adminToken)
      .field(
        'data',
        JSON.stringify([{ pkey: 'domain_check.enabled', pval: String(on) }]),
      );
    expect(saved.status).toBeLessThan(300);
  }

  /** Ask one question; the caller runs `cleanup()` when done with the record
   *  — deleting the chat cascades its log rows. */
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

  it('with clarify off: rejects an out-of-domain value, feeds the candidates back, succeeds on the retry', async () => {
    await setDomainCheck(true);
    await setClarify(false);
    sqlScript = [BAD_SQL];
    const { frames, recordId, cleanup } = await ask('查询名叫 alicia 的用户');
    try {
      const retry = frames.find((f) => f.type === 'sql-retry');
      expect(retry?.stage).toBe('intent');
      expect(retry?.gate_id).toBe('filter_value_domain');
      expect(retry?.round).toBe(1);
      // the user-facing text names the offending literal and the field
      expect(String(retry?.error)).toContain('alicia');
      expect(String(retry?.error)).toContain('users.name');
      const sqlFrames = frames.filter((f) => f.type === 'sql');
      expect(sqlFrames[sqlFrames.length - 1]?.content).toBe(GOOD_SQL);
      expect(frames.some((f) => f.type === 'error')).toBe(false);

      // The retry round's generate_sql ctx carried the LLM feedback with
      // the closest candidate values.
      expect(sqlCtx?.sqlFeedback).toContain('alicia');
      expect(sqlCtx?.sqlFeedback).toContain('alice');

      // The failed round's own ChatLog row keeps the gate on `detail`.
      const failed = await rejectedRounds(recordId);
      expect(failed).toHaveLength(1);
      expect(failed[0].operate).toBe('GENERATE_SQL');
      expect(failed[0].detail).toMatchObject({
        gate_id: 'filter_value_domain',
        stage: 'intent',
      });

      // …and the execution-details API surfaces it to the frontend.
      const gated = (await logSteps(recordId)).filter(
        (s) => s.gate_id !== null,
      );
      expect(gated.map((s) => s.gate_id)).toEqual(['filter_value_domain']);
      expect(gated[0].gate_error).toContain('alicia');
    } finally {
      await cleanup();
    }
  });

  it('with clarify on: the FIRST miss pauses with the values card instead of a retry round', async () => {
    await setDomainCheck(true);
    sqlScript = [BAD_SQL, GOOD_SQL];
    const { frames, recordId, cleanup } = await ask('查询名叫 alicia 的用户');
    try {
      const clarify = frames.find((f) => f.type === 'clarify');
      expect(clarify?.kind).toBe('values');
      expect(clarify?.round).toBe(1);
      expect(
        (clarify?.options as Array<{ value: string }>).map((o) => o.value),
      ).toEqual(['alice', 'bob', 'carol']);
      // no retry round was paid for: no retry frame, one generate_sql call,
      // one rejected round on the log with the gate
      expect(frames.some((f) => f.type === 'sql-retry')).toBe(false);
      expect(sqlScript).toEqual([GOOD_SQL]);
      expect(sqlCtx?.sqlFeedback).toBeUndefined();
      expect(frames.some((f) => f.type === 'error')).toBe(false);
      const failed = await rejectedRounds(recordId);
      expect(failed).toHaveLength(1);
      expect(failed[0].detail).toMatchObject({
        gate_id: 'filter_value_domain',
        stage: 'intent',
      });
      const rec = await prisma.chatRecord.findUniqueOrThrow({
        where: { id: recordId },
      });
      expect(rec.clarifyStatus).toBe('pending');
    } finally {
      await cleanup();
    }
  });

  it('executes the same SQL untouched while the parameter is off (the default)', async () => {
    sqlScript = [BAD_SQL];
    const { frames, recordId, cleanup } = await ask('查询名叫 alicia 的用户');
    try {
      expect(frames.some((f) => f.type === 'sql-retry')).toBe(false);
      expect(frames.some((f) => f.type === 'error')).toBe(false);
      expect(await rejectedRounds(recordId)).toEqual([]);
      const steps = await logSteps(recordId);
      expect(steps.length).toBeGreaterThan(0);
      expect(steps.every((s) => s.gate_id === null)).toBe(true);
      // the out-of-domain SQL was the one executed (and never re-generated)
      expect(sqlCtx?.sqlFeedback).toBeUndefined();
      expect(sqlScript).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('does not reject a value inside the domain', async () => {
    await setDomainCheck(true);
    sqlScript = [IN_DOMAIN_SQL];
    const { frames, recordId, cleanup } = await ask('查询名叫 alice 的用户');
    try {
      expect(frames.some((f) => f.type === 'sql-retry')).toBe(false);
      expect(await rejectedRounds(recordId)).toEqual([]);
      const steps = await logSteps(recordId);
      expect(steps.every((s) => s.gate_id === null)).toBe(true);
    } finally {
      await cleanup();
    }
  });
});
