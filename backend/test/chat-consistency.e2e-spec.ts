// Answer consistency (e2e) — a fake generate_analysis returns prose whose
// headline figure is NOT in the (fake) query result. The analysis stream must
// carry a `consistency` info frame, the record must persist the report, and the
// execution-details API must show it on the ANALYSIS step. With
// `analysis.rewrite_once` on, the stream opens a rewrite round (`reset`), the
// corrected second answer replaces the first and both log rows keep their own
// report. The predict prose is checked the same way (never rewritten).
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
/** Two rows, one numeric column: cells 1200 / 350, column sum 1550. */
const RESULT = {
  columns: ['region', 'amount'],
  rows: [
    ['华东', 1200],
    ['华南', 350],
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
  consistency: { flagged: boolean; rewritten?: boolean } | null;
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

describe('Answer consistency (e2e)', () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let prisma: PrismaService;
  /** One prose per generate_analysis round; the last one repeats. */
  let analysisScript: string[];
  let analysisCalls: 0;
  let predictScript: string[];
  let predictCalls: 0;

  beforeEach(async () => {
    analysisScript = [];
    analysisCalls = 0;
    predictScript = [];
    predictCalls = 0;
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
        generateSql: () =>
          asyncFrom<LlmGenEvent>([
            {
              type: 'result',
              data: {
                success: true,
                sql: GOOD_SQL,
                tables: ['users'],
                chartType: 'table',
                brief: 'consistency brief',
              },
            },
          ]),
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
        generateAnalysis: () => {
          analysisCalls += 1;
          const text = analysisScript.shift() ?? analysisScript[0] ?? '无数字';
          // streamed as a few content deltas + the parsed result, like the
          // real generator
          return asyncFrom<LlmGenEvent>([
            { type: 'content', delta: text.slice(0, 4) },
            { type: 'content', delta: text.slice(4) },
            { type: 'result', data: { analysis: text } },
          ]);
        },
        generatePredict: () => {
          predictCalls += 1;
          const text = predictScript.shift() ?? '平稳';
          return asyncFrom<LlmGenEvent>([
            { type: 'result', data: { predict: text, predictData: [] } },
          ]);
        },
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
        execSql: () => Promise.resolve(RESULT),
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
    await prisma.systemVariable.deleteMany({
      where: { type: 'parameter', name: 'analysis.rewrite_once' },
    });
    await app.close();
  });

  /** Ask one question (the record keeps the fake result rows). */
  async function ask(question: string): Promise<{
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
    const idFrame = sseFrames(res.text).find((f) => f.type === 'id');
    expect(idFrame).toBeDefined();
    return { recordId: idFrame?.id as number, cleanup };
  }

  async function stream(
    recordId: number,
    kind: 'analysis' | 'predict',
  ): Promise<SseFrame[]> {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${recordId}/${kind}`)
      .set(TOKEN_HEADER, adminToken)
      .send({});
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    return sseFrames(res.text);
  }

  function consistencyFrame(frames: SseFrame[]): SseFrame | undefined {
    return frames.find((f) => f.type === 'info' && f.kind === 'consistency');
  }

  /** The prose the client shows: the content deltas, reset-aware. */
  function shownText(frames: SseFrame[], frameType: string): string {
    let text = '';
    for (const f of frames.filter((f) => f.type === frameType)) {
      if (f.reset === true) text = '';
      if (typeof f.content === 'string') text += f.content;
    }
    return text;
  }

  async function logSteps(recordId: number): Promise<LogStep[]> {
    const log = await request(app.getHttpServer())
      .get(`/api/v1/chat/record/${recordId}/log`)
      .set(TOKEN_HEADER, adminToken);
    expect(log.status).toBe(200);
    return (log.body as ApiEnvelope<{ steps: LogStep[] }>).data.steps;
  }

  async function record(rid: number) {
    return prisma.chatRecord.findUniqueOrThrow({
      where: { id: rid },
      select: {
        analysis: true,
        analysisCheck: true,
        predictContent: true,
        predictCheck: true,
      },
    });
  }

  it('flags a fabricated headline on the stream, on the record and in the execution details', async () => {
    analysisScript = ['总销售额高达 99999 元。'];
    const { recordId, cleanup } = await ask('各区域销售额');
    try {
      const frames = await stream(recordId, 'analysis');
      const info = consistencyFrame(frames);
      expect(info?.msg).toBe('回答中的某个数字与查询结果不一致，请以表格为准');
      expect(info?.check).toMatchObject({
        version: 1,
        kind: 'analysis',
        flagged: true,
        reasons: ['headline_mismatch'],
        headline: { raw: '99999', value: 99999 },
        pool: { cells: 2, column_sums: 1, truncated: false },
        matched: null,
      });
      expect(frames.some((f) => f.type === 'error')).toBe(false);

      // the prose is kept verbatim (advisory) and the report sits next to it
      const rec = await record(recordId);
      expect(rec.analysis).toBe('总销售额高达 99999 元。');
      expect(rec.analysisCheck).toMatchObject({
        flagged: true,
        reasons: ['headline_mismatch'],
        headline: { value: 99999 },
      });
      // rewrite_once is OFF by default — exactly one generate_analysis call
      expect(analysisCalls).toBe(1);
      expect(frames.some((f) => f.reset === true)).toBe(false);

      // …and the execution details carry it on the ANALYSIS step
      const step = (await logSteps(recordId)).find(
        (s) => s.operate_key === 'ANALYSIS',
      );
      expect(step?.consistency).toMatchObject({
        flagged: true,
        reasons: ['headline_mismatch'],
      });
    } finally {
      await cleanup();
    }
  });

  it('stays quiet when the headline is a cell or a column sum of the result', async () => {
    analysisScript = ['华东最高，达到 1200 元；两区合计 1550 元。'];
    const { recordId, cleanup } = await ask('各区域销售额');
    try {
      const frames = await stream(recordId, 'analysis');
      expect(consistencyFrame(frames)).toBeUndefined();
      // the headline is the LARGEST figure (1550) — it matches the column sum
      expect((await record(recordId)).analysisCheck).toMatchObject({
        flagged: false,
        matched: { by: 'column_sum', value: 1550 },
      });
    } finally {
      await cleanup();
    }
  });

  it('rewrite_once: the flagged answer is rewritten once and the rewrite replaces it', async () => {
    await prisma.systemVariable.create({
      data: {
        type: 'parameter',
        varType: 'str',
        name: 'analysis.rewrite_once',
        value: 'true',
      },
    });
    analysisScript = ['总销售额高达 99999 元。', '两区合计 1550 元。'];
    const { recordId, cleanup } = await ask('各区域销售额');
    try {
      const frames = await stream(recordId, 'analysis');
      // reset opens the rewrite round; the client drops the first prose
      const resetAt = frames.findIndex(
        (f) => f.type === 'analysis-result' && f.reset === true,
      );
      expect(resetAt).toBeGreaterThan(-1);
      expect(shownText(frames, 'analysis-result')).toBe('两区合计 1550 元。');
      expect(analysisCalls).toBe(2);
      // the rewrite passes — no banner, but the report says it was rewritten
      expect(consistencyFrame(frames)).toBeUndefined();
      const rec = await record(recordId);
      expect(rec.analysis).toBe('两区合计 1550 元。');
      expect(rec.analysisCheck).toMatchObject({
        flagged: false,
        rewritten: true,
        matched: { by: 'column_sum', value: 1550 },
      });
      // both rounds keep THEIR own report on their log rows
      const analyses = (await logSteps(recordId)).filter(
        (s) => s.operate_key === 'ANALYSIS',
      );
      expect(analyses.map((s) => s.consistency)).toEqual([
        expect.objectContaining({
          flagged: true,
          reasons: ['headline_mismatch'],
        }),
        expect.objectContaining({ flagged: false, rewritten: true }),
      ]);
    } finally {
      await cleanup();
    }
  });

  it('flags the predict prose the same way and never rewrites it', async () => {
    predictScript = ['预计下月达到 88888 元。'];
    const { recordId, cleanup } = await ask('各区域销售额');
    try {
      const frames = await stream(recordId, 'predict');
      expect(consistencyFrame(frames)?.check).toMatchObject({
        kind: 'predict',
        flagged: true,
        reasons: ['headline_mismatch'],
      });
      expect(predictCalls).toBe(1);
      const rec = await record(recordId);
      expect(rec.predictContent).toBe('预计下月达到 88888 元。');
      expect(rec.predictCheck).toMatchObject({
        kind: 'predict',
        flagged: true,
      });
      const step = (await logSteps(recordId)).find(
        (s) => s.operate_key === 'PREDICT_DATA',
      );
      expect(step?.consistency).toMatchObject({ flagged: true });
    } finally {
      await cleanup();
    }
  });
});
