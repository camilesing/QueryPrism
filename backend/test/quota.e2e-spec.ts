// Quota e2e (MetaDataImprove M7) — daily LLM CHARACTER budgets charged per
// generator call. Runs the full SSE pipeline with deterministic LLM/datasource
// fakes (same pattern as chat.e2e-spec) but the REAL QuotaService + Prisma:
// each generator call reserves its prompt characters before producing content.
// A budget of 300 chars lets the first question (SQL prompt/output 100+50 and
// chart prompt/output 100+50) through and fails the second at the entry check,
// without touching the LLM fake's SQL path.
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/database/prisma.service';
import { DatasourceService } from './../src/datasource/datasource.service';
import { AiQuestionService } from './../src/llm/ai-question.service';
import { GeneratorService } from './../src/llm/generator.service';
import type { LlmGenEvent } from './../src/llm/generator.service';
import { SqlSafetyService } from './../src/chat/sql-safety.service';
import { TOKEN_HEADER, login, type ApiEnvelope } from './helpers/e2e-app';
import { SEED } from './helpers/seed';

/** Deterministic character accounting: every generator call reserves a
 *  100-char prompt and then charges a 50-char output. A full question runs
 *  generate_sql + generate_chart → 300 chars. */
const PROMPT_CHARS = 100;
const OUTPUT_CHARS = 50;
const QUESTION_CHARS = 2 * (PROMPT_CHARS + OUTPUT_CHARS);

function asyncFrom<T>(items: readonly T[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<T> => {
      let i = 0;
      return {
        next: () =>
          i >= items.length
            ? Promise.resolve({ done: true as const, value: undefined })
            : Promise.resolve({ done: false, value: items[i++] }),
      };
    },
  };
}

describe('Query quota (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let token: string;
  let quotaUid = 0;
  let quotaToken = '';
  const chatIds: number[] = [];

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(GeneratorService)
      .useValue({
        generateSql: () =>
          asyncFrom<LlmGenEvent>([
            {
              type: 'messages',
              messages: [
                {
                  type: 'system',
                  queryprism_system: false,
                  content: 'p'.repeat(PROMPT_CHARS),
                },
              ],
            },
            { type: 'content', delta: 'o'.repeat(OUTPUT_CHARS) },
            {
              type: 'result',
              data: {
                success: true,
                sql: 'SELECT 1',
                tables: [],
                chartType: 'table',
                brief: 'quota e2e',
              },
            },
          ]),
        generateChart: () =>
          asyncFrom<LlmGenEvent>([
            {
              type: 'messages',
              messages: [
                {
                  type: 'system',
                  queryprism_system: false,
                  content: 'c'.repeat(PROMPT_CHARS),
                },
              ],
            },
            { type: 'content', delta: 'o'.repeat(OUTPUT_CHARS) },
            {
              type: 'result',
              data: { chartType: 'table', config: { type: 'table' } },
            },
          ]),
      })
      .overrideProvider(AiQuestionService)
      .useValue({
        buildForSelectDatasource: () => ({ engine: 'SQLite' }),
        buildSqlContext: () => ({ engine: 'SQLite' }),
        buildForResult: () => ({ engine: 'SQLite' }),
      })
      .overrideProvider(DatasourceService)
      .useValue({
        findAll: () => Promise.resolve([]),
        findOne: () =>
          Promise.resolve({
            id: 1,
            name: 'fake-ds',
            type: 'sqlite',
            tables: [],
          }),
        execSql: () => Promise.resolve({ columns: ['id'], rows: [[1]] }),
        recallTables: () => Promise.resolve([]),
      })
      .overrideProvider(SqlSafetyService)
      .useValue({
        validate: () => ({ ok: true, tables: [] }),
        // The quota user is a normal user → the row-permission path calls
        // extractTableNames; return no tables so getRowFilters yields [].
        extractTableNames: () => [],
      })
      .compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    prisma = app.get(PrismaService);
    token = await login(app);

    // Dedicated low-budget user — NOT a workspace-default row: a default row
    // for oid 1 would poison every later suite that asks questions as admin,
    // and jest's suite order is not guaranteed.
    const account = `quota_user_${Date.now()}`;
    const created = await request(app.getHttpServer())
      .post('/api/v1/user')
      .set(TOKEN_HEADER, token)
      .send({
        account,
        password: 'Init1234!',
        email: `${account}@e2e.test`,
        name: 'Quota User',
        oid: SEED.defaultWorkspace.id,
        oid_list: [SEED.defaultWorkspace.id],
        status: 1,
      });
    expect(created.status).toBe(200);
    quotaUid = (await prisma.user.findUniqueOrThrow({ where: { account } })).id;
    quotaToken = await login(app, account, 'Init1234!');
    await prisma.queryBudget.upsert({
      where: {
        oid_subjectType_subjectId: {
          oid: SEED.defaultWorkspace.id,
          subjectType: 'user',
          subjectId: quotaUid,
        },
      },
      create: {
        oid: SEED.defaultWorkspace.id,
        subjectType: 'user',
        subjectId: quotaUid,
        dailyLimit: QUESTION_CHARS,
      },
      update: { dailyLimit: QUESTION_CHARS },
    });
  });

  afterAll(async () => {
    await prisma.queryBudget
      .deleteMany({
        where: {
          oid: SEED.defaultWorkspace.id,
          subjectType: 'user',
          subjectId: quotaUid,
        },
      })
      .catch(() => undefined);
    await prisma.queryUsageDaily
      .deleteMany({
        where: { oid: SEED.defaultWorkspace.id, subjectId: quotaUid },
      })
      .catch(() => undefined);
    // The workspace-default row is created inside a test; remove it even when
    // that test failed midway, otherwise it changes every later suite.
    await prisma.queryBudget
      .deleteMany({
        where: { oid: SEED.defaultWorkspace.id, subjectType: 'default' },
      })
      .catch(() => undefined);
    await prisma.user
      .deleteMany({ where: { id: quotaUid } })
      .catch(() => undefined);
    for (const id of chatIds) {
      await prisma.chat.deleteMany({ where: { id } }).catch(() => undefined);
    }
    await app.close();
  });

  async function askQuestion(): Promise<string> {
    const start = await request(app.getHttpServer())
      .post('/api/v1/chat/start')
      .set(TOKEN_HEADER, quotaToken)
      .send({ datasource: SEED.defaultDatasource.id });
    const chatId = (start.body as ApiEnvelope<{ id: number }>).data.id;
    chatIds.push(chatId);
    const res = await request(app.getHttpServer())
      .post('/api/v1/chat/question')
      .set(TOKEN_HEADER, quotaToken)
      .send({ chat_id: chatId, question: '查询用户数' });
    return res.text;
  }

  it('first question passes, second exhausts the character budget', async () => {
    const first = await askQuestion();
    expect(first).toContain('"type":"sql"');
    expect(first).not.toContain('"type":"error"');

    const second = await askQuestion();
    expect(second).toContain('"type":"id"'); // record still created
    expect(second).toContain('"type":"error"');
    expect(second).toContain('预算');
    // The failed record never reached the (fake) LLM.
    expect(second).not.toContain('"type":"sql"');
  });

  it('GET /system/quota reports the budget rows and today usage', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/system/quota')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const rows = (
      res.body as ApiEnvelope<
        Array<{
          subject_type: string;
          subject_id: number | null;
          daily_limit: number;
          used_today: number | null;
        }>
      >
    ).data;
    const own = rows.find(
      (r) => r.subject_type === 'user' && r.subject_id === quotaUid,
    );
    expect(own?.daily_limit).toBe(QUESTION_CHARS);
    // Rejected attempts don't consume budget — only the accepted first
    // question (two generator calls × 150 chars).
    expect(own?.used_today).toBe(QUESTION_CHARS);
    // A default row created and removed within this test cannot leak to
    // other suites (serial worker): create → visible → delete.
    await request(app.getHttpServer())
      .put('/api/v1/system/quota')
      .set(TOKEN_HEADER, token)
      .send({ subject_type: 'default', daily_limit: 50 });
    const withDefaultRes = await request(app.getHttpServer())
      .get('/api/v1/system/quota')
      .set(TOKEN_HEADER, token);
    const withDefault = (
      withDefaultRes.body as ApiEnvelope<
        Array<{ subject_type: string; daily_limit: number }>
      >
    ).data;
    const defaultRow = withDefault.find((r) => r.subject_type === 'default');
    expect(defaultRow?.daily_limit).toBe(50);
    const defRow = await prisma.queryBudget.findFirst({
      where: { oid: SEED.defaultWorkspace.id, subjectType: 'default' },
    });
    if (defRow) {
      await prisma.queryBudget.delete({ where: { id: defRow.id } });
    }
  });

  it('PUT /system/quota validates subject shape', async () => {
    const bad = await request(app.getHttpServer())
      .put('/api/v1/system/quota')
      .set(TOKEN_HEADER, token)
      .send({ subject_type: 'user', daily_limit: 5 }); // missing subject_id
    expect(bad.status).toBe(400);

    const ok = await request(app.getHttpServer())
      .put('/api/v1/system/quota')
      .set(TOKEN_HEADER, token)
      .send({ subject_type: 'user', subject_id: quotaUid, daily_limit: 99 });
    expect(ok.status).toBe(200);
    // The write path must actually persist daily_limit, not just accept it.
    const afterPut = await request(app.getHttpServer())
      .get('/api/v1/system/quota')
      .set(TOKEN_HEADER, token);
    const rowsAfter = (
      afterPut.body as ApiEnvelope<
        Array<{
          subject_type: string;
          subject_id: number | null;
          daily_limit: number;
        }>
      >
    ).data;
    const ownAfter = rowsAfter.find(
      (r) => r.subject_type === 'user' && r.subject_id === quotaUid,
    );
    expect(ownAfter?.daily_limit).toBe(99);
    // Restore the enforcement limit for... nothing further asks here; still
    // tidy the row back so afterAll state matches expectations.
    await prisma.queryBudget.update({
      where: {
        oid_subjectType_subjectId: {
          oid: SEED.defaultWorkspace.id,
          subjectType: 'user',
          subjectId: quotaUid,
        },
      },
      data: { dailyLimit: QUESTION_CHARS },
    });
  });

  it('an over-limit first prompt is rejected without consuming budget', async () => {
    // Reset today's usage, then shrink the budget below one prompt (100 chars).
    await prisma.queryUsageDaily.deleteMany({
      where: {
        oid: SEED.defaultWorkspace.id,
        subjectType: 'user',
        subjectId: quotaUid,
      },
    });
    await prisma.queryBudget.update({
      where: {
        oid_subjectType_subjectId: {
          oid: SEED.defaultWorkspace.id,
          subjectType: 'user',
          subjectId: quotaUid,
        },
      },
      data: { dailyLimit: 10 },
    });

    const res = await askQuestion();
    expect(res).toContain('"type":"error"');
    expect(res).toContain('预算');
    expect(res).not.toContain('"type":"sql"');

    // The conditional INSERT ... SELECT refused the 100-char prompt before
    // the provider stream, so nothing was consumed (no usage row at all).
    const usage = await prisma.queryUsageDaily.findFirst({
      where: {
        oid: SEED.defaultWorkspace.id,
        subjectType: 'user',
        subjectId: quotaUid,
      },
    });
    expect(usage).toBeNull();

    await prisma.queryBudget.update({
      where: {
        oid_subjectType_subjectId: {
          oid: SEED.defaultWorkspace.id,
          subjectType: 'user',
          subjectId: quotaUid,
        },
      },
      data: { dailyLimit: QUESTION_CHARS },
    });
  });
});
