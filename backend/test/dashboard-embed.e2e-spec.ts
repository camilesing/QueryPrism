// Dashboard embed links (e2e) — the admin lifecycle and the public link
// surface (info → session → content) against the real AppModule + Prisma with
// the REAL EmbedTokenGuard: the derived signing secret must keep embed
// sessions and login JWTs apart in both directions. bcrypt is real too, so
// the password / lockout cases run the actual cost-10 compares.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from './../src/database/prisma.service';
import { EMBED_CONTENT_MAX_REQUESTS } from './../src/dashboard/dashboard-embed-policy';
import {
  TOKEN_HEADER,
  bootstrapApp,
  type ApiEnvelope,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';

const EMBED_HEADER = 'X-QUERYPRISM-EMBED-TOKEN';
const MEMBER_PWD = 'Member@1234';
const PWD = 'share-pass-1';

interface EmbedSnake {
  id: number;
  dashboard_id: number;
  name: string;
  token: string;
  has_password: boolean;
  domain: string[];
  expires_at: number | null;
  status: string;
  state: string;
}

interface Session {
  access_token: string;
  expires_at: number;
}

interface Content {
  id: number;
  name: string;
  component_data: string;
  canvas_view_info: string;
  /** filter definitions (never their option SQL) + the values the server used */
  filters: string;
  resolved_params: Record<string, unknown>;
  expires_at: number | null;
  allowed_origins: string[];
}

describe('Dashboard embed links (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let defaultOid: number;
  let memberToken: string;
  let dashboardId: number;
  let dashboardName: string;
  let folderId: number;

  const http = () => request(app.getHttpServer());
  const api = http;
  // the admin JWT goes on the Test (after the verb), never on the agent
  const asAdmin = () => {
    const agent = http();
    const auth = <T extends request.Test>(t: T) =>
      t.set(TOKEN_HEADER, adminToken);
    return {
      post: (path: string) => auth(agent.post(path)),
      put: (path: string) => auth(agent.put(path)),
      delete: (path: string) => auth(agent.delete(path)),
    };
  };
  const createLink = (body: Record<string, unknown>) =>
    asAdmin().post('/api/v1/dashboard/embed').send(body);
  const info = (token: string) => api().get(`/api/v1/embed/dashboard/${token}`);
  const session = (token: string, password?: string) =>
    api()
      .post(`/api/v1/embed/dashboard/${token}/session`)
      .send(password === undefined ? {} : { password });
  const content = (token: string, accessToken: string) =>
    api()
      .get(`/api/v1/embed/dashboard/${token}/content`)
      .set(EMBED_HEADER, accessToken);
  /** A leaf dashboard — the only kind a link may target. */
  async function createDashboard(name: string): Promise<number> {
    const dash = await api()
      .post('/api/v1/dashboard/create_canvas')
      .set(TOKEN_HEADER, adminToken)
      .send({
        name,
        pid: 'root',
        node_type: 'leaf',
        component_data: JSON.stringify([]),
        canvas_style_data: JSON.stringify({ background: '#fff' }),
        canvas_view_info: JSON.stringify({}),
      });
    expect(dash.status).toBe(200);
    return (dash.body as ApiEnvelope<{ id: number }>).data.id;
  }

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);

    const login = await api()
      .post('/api/v1/login/access-token')
      .send({ username: SEED.admin.account, password: SEED.admin.password });
    adminToken = (login.body as ApiEnvelope<{ access_token: string }>).data
      .access_token;
    const infoRes = await api()
      .get('/api/v1/user/info')
      .set(TOKEN_HEADER, adminToken);
    const me = (infoRes.body as ApiEnvelope<{ id: number; oid: number }>).data;
    defaultOid = me.oid;

    // an ordinary member of the same workspace — must not manage links
    const account = `e2e-embed-member-${Date.now()}`;
    await api().post('/api/v1/user').set(TOKEN_HEADER, adminToken).send({
      account,
      password: MEMBER_PWD,
      name: 'Embed Member',
      oid: defaultOid,
    });
    const memberLogin = await api()
      .post('/api/v1/login/access-token')
      .send({ username: account, password: MEMBER_PWD });
    memberToken = (memberLogin.body as ApiEnvelope<{ access_token: string }>)
      .data.access_token;

    await prisma.dashboardEmbed.deleteMany({ where: { oid: defaultOid } });
    const suffix = Date.now();
    dashboardId = await createDashboard(`e2e-embed-dash-${suffix}`);
    dashboardName = 'e2e-embed-dash-' + suffix;
    const folder = await api()
      .post('/api/v1/dashboard/create_resource')
      .set(TOKEN_HEADER, adminToken)
      .send({
        name: `e2e-embed-folder-${suffix}`,
        pid: 'root',
        node_type: 'folder',
      });
    folderId = (folder.body as ApiEnvelope<{ id: number }>).data.id;
  });

  afterAll(async () => {
    await prisma.dashboardEmbed.deleteMany({ where: { oid: defaultOid } });
    await api()
      .delete(`/api/v1/dashboard/delete_resource/${dashboardId}/cleanup`)
      .set(TOKEN_HEADER, adminToken);
    await api()
      .delete(`/api/v1/dashboard/delete_resource/${folderId}/cleanup`)
      .set(TOKEN_HEADER, adminToken);
    await app.close();
  });

  it('only workspace admins manage links, and only for local leaf dashboards', async () => {
    const body = { dashboard_id: dashboardId, name: 'member attempt' };
    expect(
      (
        await api()
          .post('/api/v1/dashboard/embed')
          .set(TOKEN_HEADER, memberToken)
          .send(body)
      ).status,
    ).toBe(403);
    expect(
      (await api().post('/api/v1/dashboard/embed').send(body)).status,
    ).toBe(401);

    expect(
      (await createLink({ dashboard_id: 99_999_999, name: 'nowhere' })).status,
    ).toBe(404);
    // a folder is not a dashboard
    expect(
      (await createLink({ dashboard_id: folderId, name: 'folder' })).status,
    ).toBe(404);
    expect(
      (
        await createLink({
          dashboard_id: dashboardId,
          name: 'x',
          domain: 'https://example.com/path',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await createLink({
          dashboard_id: dashboardId,
          name: 'x',
          expires_at: new Date(Date.now() - 1000).toISOString(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await createLink({
          dashboard_id: dashboardId,
          name: 'x',
          password: 'abc',
        })
      ).status,
    ).toBe(400);
  });

  it('creates a protected link: the hash never leaves, the whitelist is normalized', async () => {
    const expires = Date.now() + 86_400_000;
    const res = await createLink({
      dashboard_id: dashboardId,
      name: '  q4 board ',
      password: PWD,
      domain: 'https://Host.Example.com, http://localhost:5173/',
      expires_at: new Date(expires).toISOString(),
    });
    expect(res.status).toBe(200);
    const link = (res.body as ApiEnvelope<EmbedSnake>).data;
    expect(link).toMatchObject({
      dashboard_id: dashboardId,
      name: 'q4 board',
      has_password: true,
      domain: ['https://host.example.com', 'http://localhost:5173'],
      status: 'active',
      state: 'active',
    });
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(res.text).not.toContain('passwordHash');
    expect(res.text).not.toContain(PWD);
    expect(link.expires_at).not.toBeNull(); // a link that never expires also passed
    expect(link.expires_at! - expires).toBeLessThan(1000);

    const list = await asAdmin()
      .post('/api/v1/dashboard/embed/list')
      .send({ dashboard_id: dashboardId });
    expect(
      (list.body as ApiEnvelope<EmbedSnake[]>).data.map((l) => l.id),
    ).toContain(link.id);
  });

  it('public info tells the gate what to ask, without revealing disabled / unknown links', async () => {
    const link = await mkLink({ name: 'info', password: PWD });
    const ok = await info(link.token);
    expect(ok.status).toBe(200);
    expect((ok.body as ApiEnvelope).data).toEqual({
      state: 'active',
      name: 'info',
      has_password: true,
    });
    expect((await info('z'.repeat(32))).status).toBe(404);
    await asAdmin()
      .put('/api/v1/dashboard/embed')
      .send({ id: link.id, status: 'disabled' });
    expect((await info(link.token)).status).toBe(404);
    expect((await session(link.token, PWD)).status).toBe(404);
    expect((await session('z'.repeat(32), PWD)).status).toBe(404);
  });

  it('a wrong or missing password is 401; ten failures lock the link (429)', async () => {
    const link = await mkLink({ name: 'locked', password: PWD });
    expect((await session(link.token)).status).toBe(401);
    for (let i = 0; i < 9; i++) {
      expect((await session(link.token, 'wrong-pass')).status).toBe(401);
    }
    expect((await session(link.token, 'wrong-pass')).status).toBe(429);
    // locked even for the right password
    expect((await session(link.token, PWD)).status).toBe(429);
  });

  it('session → content: only that route opens, only for that link', async () => {
    const link = await mkLink({
      name: 'open',
      domain: 'https://a.example.com',
    });
    const sess = await session(link.token);
    expect(sess.status).toBe(200);
    const { access_token, expires_at } = (sess.body as ApiEnvelope<Session>)
      .data;
    expect(typeof access_token).toBe('string');
    expect(expires_at).toBeGreaterThan(Date.now());
    expect(expires_at).toBeLessThanOrEqual(Date.now() + 12 * 3_600_000);

    // the content is the dashboard only — no stored SQL, no owner ids
    const res = await content(link.token, access_token);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<Content>).data;
    expect(data.id).toBe(dashboardId);
    expect(data.name).toBe(dashboardName);
    expect(data.allowed_origins).toEqual(['https://a.example.com']);
    expect(Object.keys(data).sort()).toEqual(
      [
        'allowed_origins',
        'canvas_style_data',
        'canvas_view_info',
        'component_data',
        'expires_at',
        'filters',
        'id',
        'name',
        'resolved_params',
      ].sort(),
    );
    // no filters on this dashboard: an empty list, and nothing was resolved
    expect(JSON.parse(data.filters)).toEqual([]);
    expect(data.resolved_params).toEqual({});

    // no session → 401; a login JWT is not an embed session
    expect((await content(link.token, '')).status).toBe(401);
    expect((await content(link.token, adminToken)).status).toBe(401);
    // …and the embed session is not a login: every JWT route rejects it
    expect(
      (
        await api()
          .post('/api/v1/dashboard/list_resource')
          .set(TOKEN_HEADER, access_token)
          .send({})
      ).status,
    ).toBe(401);
    expect(
      (
        await api()
          .get('/api/v1/user/info')
          .set('Authorization', `Bearer ${access_token}`)
      ).status,
    ).toBe(401);
    // a session of link A does not open the content of link B
    const other = await mkLink({ name: 'other' });
    expect((await content(other.token, access_token)).status).toBe(404);
  });

  it('content is rate-limited per link: the budget a minute, then 429 — another link reads on', async () => {
    // The limiter serves EXACTLY maxRequests reads per window and refuses the
    // next one (the unit contract in dashboard-embed-policy.spec). The
    // window is measured with Date.now(): freeze the clock so the whole
    // budget is spent in one window no matter how slowly the machine serves
    // the reads — the case must not depend on wall-clock time.
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const link = await mkLink({ name: 'busy' });
    const access_token = (
      (await session(link.token)).body as ApiEnvelope<Session>
    ).data.access_token;
    try {
      for (let i = 0; i < EMBED_CONTENT_MAX_REQUESTS; i++) {
        expect((await content(link.token, access_token)).status).toBe(200);
      }
      const throttled = await content(link.token, access_token);
      expect(throttled.status).toBe(429);
      // a new session does not buy a new budget: the key is the link
      const again = ((await session(link.token)).body as ApiEnvelope<Session>)
        .data.access_token;
      expect((await content(link.token, again)).status).toBe(429);
      const calm = await mkLink({ name: 'calm' });
      const calmToken = (
        (await session(calm.token)).body as ApiEnvelope<Session>
      ).data.access_token;
      expect((await content(calm.token, calmToken)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it('a new password, a new whitelist, a disable and a delete all kill issued sessions', async () => {
    const link = await mkLink({ name: 'rotate', password: PWD });
    const first = (await session(link.token, PWD)).body as ApiEnvelope<Session>;
    expect((await content(link.token, first.data.access_token)).status).toBe(
      200,
    );

    await asAdmin()
      .put('/api/v1/dashboard/embed')
      .send({ id: link.id, password: 'next-pass-1' });
    expect((await content(link.token, first.data.access_token)).status).toBe(
      401,
    );
    expect((await session(link.token, PWD)).status).toBe(401);
    const second = (await session(link.token, 'next-pass-1'))
      .body as ApiEnvelope<Session>;
    expect((await content(link.token, second.data.access_token)).status).toBe(
      200,
    );

    // a mere rename keeps the session
    await asAdmin()
      .put('/api/v1/dashboard/embed')
      .send({ id: link.id, name: 'rotated' });
    expect((await content(link.token, second.data.access_token)).status).toBe(
      200,
    );

    await asAdmin()
      .put('/api/v1/dashboard/embed')
      .send({ id: link.id, domain: 'https://b.example.com' });
    expect((await content(link.token, second.data.access_token)).status).toBe(
      401,
    );
    const third = (await session(link.token, 'next-pass-1'))
      .body as ApiEnvelope<Session>;

    await asAdmin()
      .put('/api/v1/dashboard/embed')
      .send({ id: link.id, status: 'disabled' });
    expect((await content(link.token, third.data.access_token)).status).toBe(
      404,
    );
    await asAdmin()
      .put('/api/v1/dashboard/embed')
      .send({ id: link.id, status: 'active' });
    expect((await content(link.token, third.data.access_token)).status).toBe(
      401,
    );

    // removing the password makes the link public
    await asAdmin()
      .put('/api/v1/dashboard/embed')
      .send({ id: link.id, clear_password: true });
    expect((await info(link.token)).body.data.has_password).toBe(false);
    const open = await session(link.token);
    expect(open.status).toBe(200);

    expect(
      (await asAdmin().delete(`/api/v1/dashboard/embed/${link.id}`)).status,
    ).toBe(200);
    expect((await info(link.token)).status).toBe(404);
    expect((await asAdmin().delete('/api/v1/dashboard/embed/abc')).status).toBe(
      400,
    );
  });

  it('an expired link is 410 everywhere; its run-as user must remain available', async () => {
    const link = await mkLink({
      name: 'expiring',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const sess = (await session(link.token)).body as ApiEnvelope<Session>;
    // the session never outlives the link
    expect(sess.data.expires_at).toBeLessThanOrEqual(Date.now() + 60_000);
    // force the expiry (the API refuses a past expiry on purpose)
    await prisma.dashboardEmbed.update({
      where: { id: link.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await info(link.token)).status).toBe(410);
    expect((await session(link.token)).status).toBe(410);
    expect((await content(link.token, sess.data.access_token)).status).toBe(
      410,
    );

    const gone = await mkLink({ name: 'orphan' });
    const s2 = (await session(gone.token)).body as ApiEnvelope<Session>;
    await prisma.dashboardEmbed.update({
      where: { id: gone.id },
      data: { runAsUid: 99_999_999 },
    });
    expect((await content(gone.token, s2.data.access_token)).status).toBe(401);
  });

  it('deleting the dashboard deletes its links', async () => {
    // A throwaway dashboard (not the shared one every other case links to):
    // the deletion is permanent, so the case must own what it destroys.
    const own = await createDashboard(`e2e-embed-cascade-${Date.now()}`);
    const link = await mkLink({ dashboard_id: own, name: 'cascade' });
    await api()
      .delete(`/api/v1/dashboard/delete_resource/${own}/cleanup`)
      .set(TOKEN_HEADER, adminToken);
    expect(await prisma.dashboardEmbed.count({ where: { id: link.id } })).toBe(
      0,
    );
    expect((await info(link.token)).status).toBe(404);
  });

  async function mkLink(
    extra: Record<string, unknown> = {},
  ): Promise<EmbedSnake> {
    const res = await createLink({
      dashboard_id: dashboardId,
      name: 'link',
      ...extra,
    });
    expect(res.status).toBe(200);
    return (res.body as ApiEnvelope<EmbedSnake>).data;
  }
});
