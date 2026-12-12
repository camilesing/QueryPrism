// Chat SSE values clarify (e2e, item 18) — with `domain_check.enabled` ON and
// a cached enum domain on a dimension field, a fake generate_sql that keeps
// filtering with an out-of-domain literal is rejected TWICE in one run: the
// first rejection is a normal `sql-retry`, the second one pauses the record
// with a `clarify` frame of `kind: 'values'` whose `options` carry stable ids.
// Resuming with a picked option id runs the SAME record again with the
// confirmed filter in the generate_sql ctx and persists the pick on the
// answer; a stale round token is refused without touching the record; an id
// the pause never offered is never expanded into a filter.
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/database/prisma.service';
import { DatasourceService } from './../src/datasource/datasource.service';
import { GeneratorService } from './../src/llm/generator.service';
import type { LlmGenEvent } from './../src/llm/generator.service';
import { AiQuestionService } from './../src/llm/ai-question.service';
import { encodeOptionId } from './../src/chat/clarify-pause';

const TOKEN_HEADER = 'X-QUERYPRISM-TOKEN';
const GOOD_SQL = 'SELECT id FROM users LIMIT 1000';
// `users.name` is cached as { alice, bob, carol }: `alicia` is outside it.
const BAD_SQL = "SELECT id FROM users WHERE name = 'alicia'";

interface ApiEnvelope<T = unknown> {
  success: boolean;
  code: number;
  msg: string;
  data: T;
}

interface ChatInfo {
  id: number;
}

interface ValueOption {
  id: string;
  table: string;
  column: string;
  value: string;
}

interface SseFrame {
  type: string;
  [key: string]: unknown;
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

describe('Chat SSE values clarify (e2e)', () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let prisma: PrismaService;
  // What the fake generate_sql returns, one entry per call; the last one
  // repeats.
  let sqlScript: string[];
  // The ctx the fake generate_sql LAST received.
  let sqlCtx: { sqlFeedback?: string; confirmedFilters?: string } | undefined;
  let semanticRowId: number;
  /** When true, the NEXT fake generate_sql call answers need_clarify (a
   *  table pause) instead of a SQL round. */
  let needClarifyFirst: boolean;

  beforeEach(async () => {
    sqlScript = [];
    needClarifyFirst = false;
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(GeneratorService)
      .useValue({
        selectDatasource: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { datasourceId: 1 } },
          ]),
        generateSql: (ctx: {
          sqlFeedback?: string;
          confirmedFilters?: string;
        }) => {
          sqlCtx = ctx;
          if (needClarifyFirst) {
            needClarifyFirst = false;
            return asyncFrom<LlmGenEvent>([
              {
                type: 'result',
                data: {
                  success: false,
                  needClarify: true,
                  reason: 'need the users table',
                  sql: '',
                  tables: ['users'],
                  chartType: '',
                  brief: '',
                },
              },
            ]);
          }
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
                brief: 'values brief',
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
      .send({ username: 'admin', password: 'admin' });
    expect(res.status).toBe(200);
    adminToken = (res.body as ApiEnvelope<{ access_token: string }>).data
      .access_token;
    const row = await prisma.fieldSemantic.create({
      data: {
        scope: 'GLOBAL',
        oid: 1,
        ownerUid: null,
        datasourceId: 1,
        tableName: 'users',
        fieldName: 'name',
        role: 'dimension',
        meaning: 'user name',
        enumValues: [{ value: 'alice' }, { value: 'bob' }, { value: 'carol' }],
        enabled: true,
      },
    });
    semanticRowId = row.id;
    const saved = await request(app.getHttpServer())
      .post('/api/v1/system/parameter')
      .set(TOKEN_HEADER, adminToken)
      .field(
        'data',
        JSON.stringify([{ pkey: 'domain_check.enabled', pval: 'true' }]),
      );
    expect(saved.status).toBeLessThan(300);
  });

  afterEach(async () => {
    await prisma.fieldSemantic.deleteMany({ where: { id: semanticRowId } });
    await prisma.systemVariable.deleteMany({
      where: { name: 'domain_check.enabled' },
    });
    await clearParameters();
    await app.close();
  });

  /** Opt single tests into another clarify setting (the parameters are global). */
  async function setParameter(
    name: 'clarify.enabled' | 'clarify.max_rounds',
    value: string,
  ): Promise<void> {
    await prisma.systemVariable.create({
      data: { type: 'parameter', varType: 'str', name, value },
    });
  }

  async function clearParameters(): Promise<void> {
    await prisma.systemVariable.deleteMany({
      where: { name: { in: ['clarify.enabled', 'clarify.max_rounds'] } },
    });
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
      .send({ datasource: 1 });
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

  async function resume(
    recordId: number,
    body: {
      values?: string[];
      table_ids?: number[];
      skip?: boolean;
      round?: number;
    },
  ): Promise<{ status: number; text: string; frames: SseFrame[] }> {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${recordId}/clarify`)
      .set(TOKEN_HEADER, adminToken)
      .send(body);
    return { status: res.status, text: res.text, frames: sseFrames(res.text) };
  }

  async function record(recordId: number) {
    return prisma.chatRecord.findUniqueOrThrow({ where: { id: recordId } });
  }

  /** Drive the record into a values pause: two rejected rounds. Returns the
   *  offered options. */
  async function pauseWithValues(): Promise<{
    recordId: number;
    cleanup: () => Promise<unknown>;
    frames: SseFrame[];
    options: ValueOption[];
    round: number;
  }> {
    sqlScript = [BAD_SQL, BAD_SQL, GOOD_SQL];
    const { frames, recordId, cleanup } = await ask('查询名叫 alicia 的用户');
    const clarify = frames.find((f) => f.type === 'clarify');
    expect(clarify).toBeDefined();
    expect(clarify?.kind).toBe('values');
    expect(clarify?.candidates).toBeUndefined();
    expect(clarify?.round).toBe(1);
    const options = clarify?.options as ValueOption[];
    expect(options.map((o) => o.value)).toEqual(['alice', 'bob', 'carol']);
    expect(
      options.every((o) => o.id && o.table === 'users' && o.column === 'name'),
    ).toBe(true);
    return {
      recordId,
      cleanup,
      frames,
      options,
      round: clarify?.round as number,
    };
  }

  it('pauses with value options after the second domain rejection', async () => {
    const { frames, recordId, cleanup } = await pauseWithValues();
    try {
      // round 1 → retry frame; round 2 → the pause (no second retry frame)
      const retries = frames.filter((f) => f.type === 'sql-retry');
      expect(retries).toHaveLength(1);
      expect(retries[0]).toMatchObject({
        round: 1,
        gate_id: 'filter_value_domain',
        stage: 'intent',
      });
      expect(frames[frames.length - 1]?.type).toBe('finish');
      expect(frames.some((f) => f.type === 'error')).toBe(false);
      // the record is pending on the values pause
      const rec = await record(recordId);
      expect(rec.clarifyStatus).toBe('pending');
      expect(rec.clarifyRound).toBe(1);
      expect(rec.clarify).toMatchObject({ kind: 'values', round: 1 });
      // BOTH rejected rounds keep the gate on their own log rows
      const failed = await prisma.chatLog.findMany({
        where: {
          chatRecordId: recordId,
          error: true,
          operate: { startsWith: 'GENERATE_SQL' },
        },
      });
      expect(failed).toHaveLength(2);
      expect(
        failed.every(
          (r) =>
            (r.detail as { gate_id?: string })?.gate_id ===
            'filter_value_domain',
        ),
      ).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('resumes the same record with a picked option and confirms the filter', async () => {
    const { recordId, cleanup, options, round } = await pauseWithValues();
    try {
      const alice = options.find((o) => o.value === 'alice') as ValueOption;
      sqlCtx = undefined;
      const { status, frames } = await resume(recordId, {
        values: [alice.id],
        round,
      });
      expect(status).toBe(200);
      expect(frames.some((f) => f.type === 'error')).toBe(false);
      expect(frames[frames.length - 1]?.type).toBe('finish');
      const sqlFrames = frames.filter((f) => f.type === 'sql');
      expect(sqlFrames[sqlFrames.length - 1]?.content).toBe(GOOD_SQL);

      // the resumed generate_sql saw the confirmed filter (and no retry feedback)
      expect(sqlCtx?.confirmedFilters).toContain('users.name');
      expect(sqlCtx?.confirmedFilters).toContain('alice');
      expect(sqlCtx?.sqlFeedback).toBeUndefined();

      const rec = await record(recordId);
      expect(rec.clarifyStatus).toBe('answered');
      expect(rec.finish).toBe(true);
      expect(rec.clarifyAnswer).toMatchObject({ values: ['users.name=alice'] });
      expect(rec.clarifyAnswer).not.toHaveProperty('table_ids');
    } finally {
      await cleanup();
    }
  });

  it('refuses a stale round token without touching the pending record', async () => {
    const { recordId, cleanup, options, round } = await pauseWithValues();
    try {
      const alice = options.find((o) => o.value === 'alice') as ValueOption;
      const stale = await resume(recordId, {
        values: [alice.id],
        round: round + 5,
      });
      expect(stale.status).toBe(400);
      expect(stale.frames).toEqual([]);
      const rec = await record(recordId);
      expect(rec.clarifyStatus).toBe('pending');
      expect(rec.clarifyAnswer).toBeNull();

      // the stale attempt did not consume the claim: the right token resumes
      const ok = await resume(recordId, { values: [alice.id], round });
      expect(ok.status).toBe(200);
      expect((await record(recordId)).clarifyStatus).toBe('answered');
    } finally {
      await cleanup();
    }
  });

  it('refuses option ids the pause did not offer and leaves the record pending', async () => {
    const { recordId, cleanup, round } = await pauseWithValues();
    try {
      const forged = encodeOptionId('users', 'name', 'evil');
      sqlCtx = undefined;
      const { status, frames } = await resume(recordId, {
        values: [forged],
        round,
      });
      // nothing picked → the same 400 as an empty answer, nothing was run
      expect(status).toBe(400);
      expect(frames).toEqual([]);
      expect(sqlCtx).toBeUndefined();
      const rec = await record(recordId);
      expect(rec.clarifyStatus).toBe('pending');
      expect(rec.clarifyAnswer).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('does not pause while clarify is disabled: the second rejection retries as usual', async () => {
    await setParameter('clarify.enabled', 'false');
    sqlScript = [BAD_SQL, BAD_SQL, GOOD_SQL];
    const { frames, recordId, cleanup } = await ask('查询名叫 alicia 的用户');
    try {
      // clarify is switched off for this deployment: no card, ever — the
      // gate keeps retrying and the third round (the good SQL) runs
      expect(frames.some((f) => f.type === 'clarify')).toBe(false);
      expect(frames.filter((f) => f.type === 'sql-retry')).toHaveLength(2);
      const sqlFrames = frames.filter((f) => f.type === 'sql');
      expect(sqlFrames[sqlFrames.length - 1]?.content).toBe(GOOD_SQL);
      const rec = await record(recordId);
      expect(rec.clarifyStatus).toBeNull();
      expect(rec.finish).toBe(true);
      expect(rec.error).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('does not pause after the user skipped the table question', async () => {
    await setParameter('clarify.max_rounds', '2');
    // round 1: the LLM asks for tables; the user skips. Rounds 2 and 3 of
    // the resumed run: two domain rejections, then the good SQL.
    needClarifyFirst = true;
    sqlScript = [BAD_SQL, BAD_SQL, GOOD_SQL];
    const { frames, recordId, cleanup } = await ask('查询名叫 alicia 的用户');
    try {
      const tablePause = frames.find((f) => f.type === 'clarify');
      expect(tablePause?.round).toBe(1);
      const { status, frames: resumed } = await resume(recordId, {
        skip: true,
        round: 1,
      });
      expect(status).toBe(200);
      // "just generate" closes the gate for the record: no second card
      expect(resumed.some((f) => f.type === 'clarify')).toBe(false);
      expect(resumed.filter((f) => f.type === 'sql-retry')).toHaveLength(2);
      const sqlFrames = resumed.filter((f) => f.type === 'sql');
      expect(sqlFrames[sqlFrames.length - 1]?.content).toBe(GOOD_SQL);
      const rec = await record(recordId);
      expect(rec.clarifyRound).toBe(1);
      expect(rec.clarifyStatus).toBe('skipped');
      expect(rec.finish).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('a values pause after a table pause keeps the earlier table picks', async () => {
    await setParameter('clarify.max_rounds', '2');
    const buildSqlContext = jest.spyOn(
      app.get(AiQuestionService),
      'buildSqlContext',
    );
    // round 1: table pause; the resumed run (narrowed to users) is rejected
    // twice → values pause (round 2); the picked value runs the good SQL.
    needClarifyFirst = true;
    sqlScript = [BAD_SQL, BAD_SQL, GOOD_SQL];
    const { frames, recordId, cleanup } = await ask('查询名叫 alicia 的用户');
    try {
      const tablePause = frames.find((f) => f.type === 'clarify');
      expect(tablePause?.round).toBe(1);
      const narrowed = await resume(recordId, { table_ids: [1], round: 1 });
      expect(narrowed.status).toBe(200);
      const valuesPause = narrowed.frames.find((f) => f.type === 'clarify');
      expect(valuesPause?.kind).toBe('values');
      expect(valuesPause?.round).toBe(2);
      const options = valuesPause?.options as ValueOption[];
      const alice = options.find((o) => o.value === 'alice') as ValueOption;

      const calls = (): unknown[] | undefined => {
        const last =
          buildSqlContext.mock.calls[buildSqlContext.mock.calls.length - 1];
        return (last?.[0] as { tableIds?: number[] } | undefined)?.tableIds;
      };
      const picked = await resume(recordId, {
        values: [alice.id],
        round: 2,
      });
      expect(picked.status).toBe(200);
      expect(picked.frames.some((f) => f.type === 'error')).toBe(false);
      const sqlFrames = picked.frames.filter((f) => f.type === 'sql');
      expect(sqlFrames[sqlFrames.length - 1]?.content).toBe(GOOD_SQL);

      // the value answer is forced onto the tables the user picked in
      // round 1 (the values payload lists values, not candidates)…
      expect(calls()).toEqual([1]);
      // …and the stored answer keeps both for the history label
      const rec = await record(recordId);
      expect(rec.clarifyStatus).toBe('answered');
      expect(rec.finish).toBe(true);
      expect(rec.clarifyAnswer).toMatchObject({
        table_ids: [1],
        table_names: ['users'],
        values: ['users.name=alice'],
      });
    } finally {
      buildSqlContext.mockRestore();
      await cleanup();
    }
  });
});
