// Chart style (e2e) — the whitelist endpoint, the saved style presets and
// the record-scoped restyle route, with the LLM replaced by a deterministic
// fake GeneratorService (the real Prisma + QuotaService: no budget row is
// configured, so the round is unlimited and charges nothing).
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/database/prisma.service';
import { GeneratorService } from './../src/llm/generator.service';
import type { AiModelQuestion } from './../src/llm/ai-question';

const TOKEN_HEADER = 'X-QUERYPRISM-TOKEN';
const OUTSIDER_PWD = 'Outsider@1234';
const RESTYLE_ANSWER =
  '{"type":"line","title":"销量趋势","style":{"palette":["#2563eb"],"label":{"enabled":true}}}';

interface ApiEnvelope<T = unknown> {
  success: boolean;
  code: number;
  msg: string;
  data: T;
}

interface PresetSnake {
  id: number;
  name: string;
  chart_type: string;
  style: Record<string, unknown>;
  create_by: number;
  can_write: boolean;
}

const CHART = {
  type: 'column',
  title: '月度销量',
  axis: {
    x: { name: '月', value: 'month' },
    y: [{ name: '销量', value: 'sales' }],
  },
};

// Object-form async iterable so ESLint's require-await stays quiet (no
// `async function*` without await) — the chat.e2e-spec pattern.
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

describe('Chart style (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let adminUid: number;
  let defaultOid: number;
  let wsB: number;
  let outsiderToken: string;
  let chatId: number;
  const ctxs: AiModelQuestion[] = [];

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(GeneratorService)
      .useValue({
        restyleChart: (ctx: AiModelQuestion) => {
          ctxs.push(ctx);
          return asyncFrom([
            {
              type: 'messages',
              messages: [
                { type: 'system', queryprism_system: false, content: 's' },
              ],
            },
            { type: 'content', delta: RESTYLE_ANSWER },
            { type: 'result', data: { text: RESTYLE_ANSWER } },
          ]);
        },
      })
      .compile();
    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    prisma = app.get(PrismaService);

    const login = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .send({ username: 'admin', password: 'admin' });
    adminToken = (login.body as ApiEnvelope<{ access_token: string }>).data
      .access_token;
    const info = await request(app.getHttpServer())
      .get('/api/v1/user/info')
      .set(TOKEN_HEADER, adminToken);
    const infoData = (info.body as ApiEnvelope<{ id: number; oid: number }>)
      .data;
    adminUid = infoData.id;
    defaultOid = infoData.oid;

    const wsRes = await request(app.getHttpServer())
      .post('/api/v1/system/workspace')
      .set(TOKEN_HEADER, adminToken)
      .send({ name: `e2e-style-${Date.now()}` });
    wsB = (wsRes.body as ApiEnvelope<{ id: number }>).data.id;
    const account = `e2e-style-outsider-${Date.now()}`;
    await request(app.getHttpServer())
      .post('/api/v1/user')
      .set(TOKEN_HEADER, adminToken)
      .send({
        account,
        password: OUTSIDER_PWD,
        name: 'Style Outsider',
        oid: wsB,
      });
    const outsiderLogin = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .send({ username: account, password: OUTSIDER_PWD });
    outsiderToken = (
      outsiderLogin.body as ApiEnvelope<{ access_token: string }>
    ).data.access_token;

    const chat = await prisma.chat.create({
      data: { oid: defaultOid, createBy: adminUid, title: 'style e2e' },
    });
    chatId = chat.id;
  });

  afterAll(async () => {
    await prisma.chat.deleteMany({ where: { id: chatId } });
    await prisma.chartStylePreset.deleteMany({ where: { oid: defaultOid } });
    await request(app.getHttpServer())
      .delete(`/api/v1/system/workspace/${wsB}`)
      .set(TOKEN_HEADER, adminToken);
    await app.close();
  });

  async function newRecord(): Promise<number> {
    const r = await prisma.chatRecord.create({
      data: {
        chatId,
        oid: defaultOid,
        createBy: adminUid,
        question: 'q',
        chart: CHART,
        chartType: 'column',
        sqlExecResult: {
          columns: ['month', 'sales'],
          rows: [
            ['2026-01', 12],
            ['2026-02', 8],
          ],
        },
      },
    });
    return r.id;
  }

  it('exposes the whitelist per chart type behind the JWT guard', async () => {
    const anonymous = await request(app.getHttpServer()).get(
      '/api/v1/chart/style/schema?chart_type=line',
    );
    expect(anonymous.status).toBe(401);
    const res = await request(app.getHttpServer())
      .get('/api/v1/chart/style/schema?chart_type=line')
      .set(TOKEN_HEADER, adminToken);
    expect(res.status).toBe(200);
    const data = (
      res.body as ApiEnvelope<{
        type: string;
        properties: Array<{ path: string }>;
      }>
    ).data;
    expect(data.type).toBe('line');
    expect(data.properties.map((p) => p.path)).toContain('lineWidth');
    expect(data.properties.map((p) => p.path)).not.toContain('radius');
    const bad = await request(app.getHttpServer())
      .get('/api/v1/chart/style/schema?chart_type=radar')
      .set(TOKEN_HEADER, adminToken);
    expect(bad.status).toBe(400);
  });

  it('saves, lists, updates and deletes workspace style presets', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/v1/chart/style/presets')
      .set(TOKEN_HEADER, adminToken)
      .send({
        name: 'brand blue',
        chart_type: 'column',
        style: { palette: ['#2563eb'], radius: 12, bogus: 1 },
      });
    expect(created.status).toBe(200);
    const preset = (created.body as ApiEnvelope<PresetSnake>).data;
    expect(preset).toMatchObject({
      name: 'brand blue',
      chart_type: 'column',
      style: { palette: ['#2563EB'], radius: 12 },
      create_by: adminUid,
      can_write: true,
    });
    expect(created.text).not.toContain('oid');

    const list = await request(app.getHttpServer())
      .get('/api/v1/chart/style/presets?chart_type=column')
      .set(TOKEN_HEADER, adminToken);
    expect(
      (list.body as ApiEnvelope<PresetSnake[]>).data.map((p) => p.id),
    ).toContain(preset.id);

    const updated = await request(app.getHttpServer())
      .put('/api/v1/chart/style/presets')
      .set(TOKEN_HEADER, adminToken)
      .send({ id: preset.id, name: 'brand blue v2', style: { radius: 6 } });
    expect((updated.body as ApiEnvelope<PresetSnake>).data).toMatchObject({
      id: preset.id,
      name: 'brand blue v2',
      style: { radius: 6 },
    });

    // the presets of the default workspace are invisible from workspace B
    const foreign = await request(app.getHttpServer())
      .get('/api/v1/chart/style/presets')
      .set(TOKEN_HEADER, outsiderToken);
    expect(
      ((foreign.body as ApiEnvelope<PresetSnake[]>).data ?? []).map(
        (p) => p.id,
      ),
    ).not.toContain(preset.id);
    const foreignDelete = await request(app.getHttpServer())
      .delete(`/api/v1/chart/style/presets/${preset.id}`)
      .set(TOKEN_HEADER, outsiderToken);
    expect(foreignDelete.status).toBe(404);

    const invalid = await request(app.getHttpServer())
      .post('/api/v1/chart/style/presets')
      .set(TOKEN_HEADER, adminToken)
      .send({ name: 'x', chart_type: 'radar', style: { radius: 1 } });
    expect(invalid.status).toBe(400);
    const empty = await request(app.getHttpServer())
      .post('/api/v1/chart/style/presets')
      .set(TOKEN_HEADER, adminToken)
      .send({ name: 'x', chart_type: 'column', style: { bogus: 1 } });
    expect(empty.status).toBe(400);

    const removed = await request(app.getHttpServer())
      .delete(`/api/v1/chart/style/presets/${preset.id}`)
      .set(TOKEN_HEADER, adminToken);
    expect(removed.status).toBe(200);
    const gone = await request(app.getHttpServer())
      .delete(`/api/v1/chart/style/presets/${preset.id}`)
      .set(TOKEN_HEADER, adminToken);
    expect(gone.status).toBe(404);
  });

  it('restyles a stateless chart (dashboard editor) with one charged round', async () => {
    ctxs.length = 0;
    const before = await prisma.queryUsageDaily.findMany({
      where: { oid: defaultOid },
    });
    const res = await request(app.getHttpServer())
      .post('/api/v1/chart/style/restyle')
      .set(TOKEN_HEADER, adminToken)
      .send({
        chart: { ...CHART, style: { radius: 2 } },
        instruction: 'make it a blue line',
        rows: [{ month: '2026-01', sales: 12 }],
      });
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope).data).toEqual({
      type: 'line',
      title: '销量趋势',
      style: { palette: ['#2563EB'], label: { enabled: true } },
    });
    expect(ctxs).toHaveLength(1);
    expect(ctxs[0].chartContext).toContain('<chart>');
    expect(ctxs[0].chartSampleRows).toContain('"sales":12');
    expect(ctxs[0].styleSchema).toContain('- radius (number 0-20 px)');
    expect(ctxs[0].styleRequest).toBe('make it a blue line');
    // no budget row → unlimited → nothing is tracked
    expect(
      await prisma.queryUsageDaily.findMany({ where: { oid: defaultOid } }),
    ).toEqual(before);

    const badType = await request(app.getHttpServer())
      .post('/api/v1/chart/style/restyle')
      .set(TOKEN_HEADER, adminToken)
      .send({ chart: { type: 'radar' }, instruction: 'x' });
    expect(badType.status).toBe(400);
    const noInstruction = await request(app.getHttpServer())
      .post('/api/v1/chart/style/restyle')
      .set(TOKEN_HEADER, adminToken)
      .send({ chart: CHART, instruction: '' });
    expect(noInstruction.status).toBe(400);
  });

  it('applies a known style to a record without a model and persists it', async () => {
    const rid = await newRecord();
    const res = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({ style: { palette: ['#ff0000'] }, title: '新标题' });
    expect(res.status).toBe(200);
    const chart = (res.body as ApiEnvelope<{ chart: Record<string, unknown> }>)
      .data.chart;
    expect(chart).toEqual({
      ...CHART,
      title: '新标题',
      style: { palette: ['#FF0000'] },
    });
    const stored = await prisma.chatRecord.findUnique({ where: { id: rid } });
    expect(stored?.chart).toEqual(chart);
    expect(stored?.chartType).toBe('column');

    const outsider = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, outsiderToken)
      .send({ style: { radius: 1 } });
    expect(outsider.status).toBe(404);

    // an explicitly empty title CLEARS it (so a chart without a title stays
    // stylable — the panel always sends the title it shows); an absent one
    // keeps it and a too-long one is still refused
    const cleared = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({ title: '' });
    expect(cleared.status).toBe(200);
    const storedCleared = await prisma.chatRecord.findUnique({
      where: { id: rid },
    });
    expect(JSON.parse(JSON.stringify(storedCleared?.chart))).toEqual({
      ...CHART,
      title: '',
      style: { palette: ['#FF0000'] },
    });
    const tooLong = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({ title: 'x'.repeat(201) });
    expect(tooLong.status).toBe(400);
  });

  it('restyles a record: the rows come from the record, the chart read back carries the style', async () => {
    const rid = await newRecord();
    ctxs.length = 0;
    const res = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({ instruction: ' 改成折线，蓝色，显示数值 ' });
    expect(res.status).toBe(200);
    expect(ctxs).toHaveLength(1);
    expect(ctxs[0].chartSampleRows).toContain('"sales":8');
    expect(ctxs[0].styleRequest).toBe('改成折线，蓝色，显示数值');
    const stored = await prisma.chatRecord.findUnique({ where: { id: rid } });
    expect(stored?.chartType).toBe('line');
    expect(JSON.parse(JSON.stringify(stored?.chart))).toEqual({
      ...CHART,
      type: 'line',
      title: '销量趋势',
      style: { palette: ['#2563EB'], label: { enabled: true } },
    });

    // the normal chat read path hands the styled chart to the frontend
    const read = await request(app.getHttpServer())
      .get(`/api/v1/chat/${chatId}`)
      .set(TOKEN_HEADER, adminToken);
    const record = (
      read.body as ApiEnvelope<{
        records: Array<{ id: number; chart: string }>;
      }>
    ).data.records.find((r) => r.id === rid);
    expect(JSON.parse(record?.chart ?? '{}')).toMatchObject({
      type: 'line',
      style: { palette: ['#2563EB'] },
    });

    // both or neither of instruction / style → 400, nothing is written
    const both = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({ instruction: 'x', style: { radius: 1 } });
    expect(both.status).toBe(400);
    const neither = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({});
    expect(neither.status).toBe(400);
    const badId = await request(app.getHttpServer())
      .post('/api/v1/chat/record/abc/chart-style')
      .set(TOKEN_HEADER, adminToken)
      .send({ instruction: 'x' });
    expect(badId.status).toBe(400);
  });
});
