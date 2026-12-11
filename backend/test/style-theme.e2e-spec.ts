// Style themes + Agent Skills (e2e) — the token whitelist, the stateless
// resolve and generate routes, the saved themes with their workspace
// scoping, the record route's `theme_id`, and the admin-only skill registry,
// with the LLM replaced by a deterministic fake GeneratorService (the real
// Prisma + QuotaService: no budget row is configured, so the round is
// unlimited and charges nothing).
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
const THEME_ANSWER = JSON.stringify({
  name: '青瓷蓝',
  theme: {
    colors: {
      background: '#F7F2EB',
      text: '#081F5C',
      data: ['#334EAC', '#7096D1'],
    },
    shape: { barRadius: 6 },
  },
});

interface ApiEnvelope<T = unknown> {
  success: boolean;
  code: number;
  msg: string;
  data: T;
}

interface ThemeSnake {
  id: number;
  name: string;
  theme: Record<string, unknown>;
  can_write: boolean;
  skills: string[];
  warnings: string[];
  resolved_styles: Record<string, Record<string, unknown>>;
}

const CHART = {
  type: 'column',
  title: '月度销量',
  axis: {
    x: { name: '月', value: 'month' },
    y: [{ name: '销量', value: 'sales' }],
  },
};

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

describe('Style themes + Agent Skills (e2e)', () => {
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
        generateStyleTheme: (ctx: AiModelQuestion) => {
          ctxs.push(ctx);
          return asyncFrom([
            {
              type: 'messages',
              messages: [
                { type: 'system', queryprism_system: false, content: 's' },
              ],
            },
            { type: 'content', delta: THEME_ANSWER },
            { type: 'result', data: { text: THEME_ANSWER } },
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
      .send({ name: `e2e-theme-${Date.now()}` });
    wsB = (wsRes.body as ApiEnvelope<{ id: number }>).data.id;
    const account = `e2e-theme-outsider-${Date.now()}`;
    await request(app.getHttpServer())
      .post('/api/v1/user')
      .set(TOKEN_HEADER, adminToken)
      .send({
        account,
        password: OUTSIDER_PWD,
        name: 'Theme Outsider',
        oid: wsB,
      });
    const outsiderLogin = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .send({ username: account, password: OUTSIDER_PWD });
    outsiderToken = (
      outsiderLogin.body as ApiEnvelope<{ access_token: string }>
    ).data.access_token;

    const chat = await prisma.chat.create({
      data: { oid: defaultOid, createBy: adminUid, title: 'theme e2e' },
    });
    chatId = chat.id;
  });

  afterAll(async () => {
    await prisma.chat.deleteMany({ where: { id: chatId } });
    await prisma.styleTheme.deleteMany({ where: { oid: defaultOid } });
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

  it('exposes the token whitelist and resolves a theme without an LLM round', async () => {
    const anonymous = await request(app.getHttpServer()).get(
      '/api/v1/chart/style/themes/schema',
    );
    expect(anonymous.status).toBe(401);
    const schema = await request(app.getHttpServer())
      .get('/api/v1/chart/style/themes/schema')
      .set(TOKEN_HEADER, adminToken);
    const paths = (
      schema.body as ApiEnvelope<{ properties: Array<{ path: string }> }>
    ).data.properties.map((p) => p.path);
    expect(paths).toContain('colors.background');
    expect(paths).toContain('chart.legendPosition');
    expect(paths).not.toContain('colors.bogus');

    const resolved = await request(app.getHttpServer())
      .post('/api/v1/chart/style/themes/resolve')
      .set(TOKEN_HEADER, adminToken)
      .send({
        theme: {
          colors: {
            background: '#F7F2EB',
            text: '#081F5C',
            data: ['#334EAC', 'junk'],
            bogus: 1,
          },
          shape: { barRadius: 99 },
        },
      });
    expect(resolved.status).toBe(200);
    const data = (resolved.body as ApiEnvelope<ThemeSnake>).data;
    expect(data.theme).toEqual({
      colors: { background: '#F7F2EB', text: '#081F5C', data: ['#334EAC'] },
      shape: { barRadius: 20 },
    });
    expect(data.resolved_styles.column).toMatchObject({
      palette: ['#334EAC'],
      radius: 20,
      background: '#F7F2EB',
    });
    expect(data.resolved_styles.table).toEqual({
      title: { color: '#081F5C' },
    });
    expect(data.warnings).toEqual([]);
    expect(ctxs).toHaveLength(0);

    const bad = await request(app.getHttpServer())
      .post('/api/v1/chart/style/themes/resolve')
      .set(TOKEN_HEADER, adminToken)
      .send({ theme: { colors: { text: '#000' } } });
    expect(bad.status).toBe(400);
  });

  it('generates a theme from a request (fake model) and refines a base theme', async () => {
    const generated = await request(app.getHttpServer())
      .post('/api/v1/chart/style/themes/generate')
      .set(TOKEN_HEADER, adminToken)
      .send({ instruction: '  青瓷蓝，年报感  ' });
    expect(generated.status).toBe(200);
    const out = (generated.body as ApiEnvelope<ThemeSnake>).data;
    expect(out.name).toBe('青瓷蓝');
    expect(out.theme).toEqual({
      colors: {
        background: '#F7F2EB',
        text: '#081F5C',
        data: ['#334EAC', '#7096D1'],
      },
      shape: { barRadius: 6 },
    });
    expect(out.resolved_styles.column).toMatchObject({ radius: 6 });
    // no skill root is configured in the e2e environment
    expect(out.skills).toEqual([]);
    expect(ctxs[0].styleGuides).toContain('no design guide is loaded');
    expect(ctxs[0].themeSchema).toContain('colors.background (color) REQUIRED');
    expect(ctxs[0].currentTheme).toBe('');
    expect(ctxs[0].styleRequest).toBe('青瓷蓝，年报感');

    // a base theme is fenced and the (full) answer overrides it
    const refined = await request(app.getHttpServer())
      .post('/api/v1/chart/style/themes/generate')
      .set(TOKEN_HEADER, adminToken)
      .send({
        instruction: 'warmer',
        base_theme: {
          colors: { background: '#FFFFFF', text: '#000000', data: ['#111111'] },
        },
      });
    expect(refined.status).toBe(200);
    expect(ctxs[1].currentTheme).toContain('"background":"#FFFFFF"');
    expect((refined.body as ApiEnvelope<ThemeSnake>).data.theme.colors).toEqual(
      out.theme.colors,
    );

    const unusable = await request(app.getHttpServer())
      .post('/api/v1/chart/style/themes/generate')
      .set(TOKEN_HEADER, adminToken)
      .send({ instruction: 'x', base_theme: { colors: {} } });
    expect(unusable.status).toBe(400);
  });

  it('saves, lists, renames and deletes workspace themes; other workspaces see none', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/v1/chart/style/themes')
      .set(TOKEN_HEADER, adminToken)
      .send({
        name: 'celadon',
        theme: {
          colors: { background: '#F7F2EB', text: '#081F5C', data: ['#334EAC'] },
        },
        prompt: '青瓷蓝',
        skills: ['lieflat-charts'],
      });
    expect(created.status).toBe(200);
    const theme = (created.body as ApiEnvelope<ThemeSnake>).data;
    expect(theme).toMatchObject({
      name: 'celadon',
      can_write: true,
      skills: ['lieflat-charts'],
      warnings: [],
    });
    expect(theme.resolved_styles.line).toMatchObject({
      palette: ['#334EAC'],
      background: '#F7F2EB',
    });
    expect(created.text).not.toContain('oid');

    const list = await request(app.getHttpServer())
      .get('/api/v1/chart/style/themes')
      .set(TOKEN_HEADER, adminToken);
    expect(
      (list.body as ApiEnvelope<ThemeSnake[]>).data.map((t) => t.id),
    ).toContain(theme.id);

    const renamed = await request(app.getHttpServer())
      .put('/api/v1/chart/style/themes')
      .set(TOKEN_HEADER, adminToken)
      .send({ id: theme.id, name: 'celadon v2' });
    expect((renamed.body as ApiEnvelope<ThemeSnake>).data).toMatchObject({
      id: theme.id,
      name: 'celadon v2',
    });

    // workspace B neither lists nor writes the default workspace's themes
    const outsiderList = await request(app.getHttpServer())
      .get('/api/v1/chart/style/themes')
      .set(TOKEN_HEADER, outsiderToken);
    expect(
      (outsiderList.body as ApiEnvelope<ThemeSnake[]>).data.map((t) => t.id),
    ).not.toContain(theme.id);
    const outsiderUpdate = await request(app.getHttpServer())
      .put('/api/v1/chart/style/themes')
      .set(TOKEN_HEADER, outsiderToken)
      .send({ id: theme.id, name: 'hijack' });
    expect(outsiderUpdate.status).toBe(404);

    const bad = await request(app.getHttpServer())
      .post('/api/v1/chart/style/themes')
      .set(TOKEN_HEADER, adminToken)
      .send({ name: 'broken', theme: { colors: { text: '#000' } } });
    expect(bad.status).toBe(400);

    const removed = await request(app.getHttpServer())
      .delete(`/api/v1/chart/style/themes/${theme.id}`)
      .set(TOKEN_HEADER, adminToken);
    expect((removed.body as ApiEnvelope<{ success: true }>).data).toEqual({
      success: true,
    });
  });

  it('applies a saved theme to a record and refuses theme + style together', async () => {
    const saved = (
      await request(app.getHttpServer())
        .post('/api/v1/chart/style/themes')
        .set(TOKEN_HEADER, adminToken)
        .send({
          name: 'for record',
          theme: {
            colors: {
              background: '#F7F2EB',
              text: '#081F5C',
              data: ['#334EAC'],
            },
            shape: { barRadius: 6 },
          },
        })
    ).body as ApiEnvelope<ThemeSnake>;
    const rid = await newRecord();
    const res = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({ theme_id: saved.data.id });
    expect(res.status).toBe(200);
    const chart = (
      res.body as ApiEnvelope<{ chart: { style: Record<string, unknown> } }>
    ).data.chart;
    expect(chart.style).toMatchObject({
      palette: ['#334EAC'],
      background: '#F7F2EB',
      radius: 6,
      title: { color: '#081F5C' },
    });
    const stored = await prisma.chatRecord.findUnique({ where: { id: rid } });
    expect((stored?.chart as { style?: unknown }).style).toEqual(chart.style);

    const conflict = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({ theme_id: saved.data.id, style: { radius: 1 } });
    expect(conflict.status).toBe(400);
    const missing = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/chart-style`)
      .set(TOKEN_HEADER, adminToken)
      .send({ theme_id: 999999 });
    expect(missing.status).toBe(404);
  });

  it('lists the skill registry for uid 1 only and 404s an unknown skill', async () => {
    const denied = await request(app.getHttpServer())
      .get('/api/v1/system/skills')
      .set(TOKEN_HEADER, outsiderToken);
    expect(denied.status).toBe(403);
    const anonymous = await request(app.getHttpServer()).get(
      '/api/v1/system/skills',
    );
    expect(anonymous.status).toBe(401);
    const res = await request(app.getHttpServer())
      .get('/api/v1/system/skills')
      .set(TOKEN_HEADER, adminToken);
    expect(res.status).toBe(200);
    const data = (
      res.body as ApiEnvelope<{
        skills: unknown[];
        roots: string[];
        guide_chars: number;
      }>
    ).data;
    expect(Array.isArray(data.skills)).toBe(true);
    expect(typeof data.guide_chars).toBe('number');
    const ghost = await request(app.getHttpServer())
      .put('/api/v1/system/skills/ghost-skill')
      .set(TOKEN_HEADER, adminToken)
      .send({ enabled: true });
    expect(ghost.status).toBe(404);
    // a name longer than the limit is a 400 (".." itself is normalized away
    // by the HTTP client before it reaches the router)
    const invalid = await request(app.getHttpServer())
      .put(`/api/v1/system/skills/${'a'.repeat(121)}`)
      .set(TOKEN_HEADER, adminToken)
      .send({ enabled: true });
    expect(invalid.status).toBe(400);
  });
});
