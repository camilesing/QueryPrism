// Dashboard SQL views + filters (e2e) — the whole filter round trip against
// the real AppModule + Prisma + a temp sqlite datasource: a dashboard saved
// with filter definitions and view SQL referencing {{param}}; load_resource
// with params → resolved_params + the substituted SQL executed; query_views
// (values, component subset, per-view failure, creator-only); test_sql
// (substitution, 400 on a bad param, the read-only gate); filter_options
// (static + option SQL); and the embed surface (content exposes the filters
// without their option SQL, query, filter_options).
//
// Messages are localized (zh-CN for the seeded admin): assertions look for
// ASCII fragments (parameter names) only.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import { PrismaService } from './../src/database/prisma.service';
import { encryptFrontendConfig } from './../src/datasource/frontend-config-crypto';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  uniqueName,
  type ApiEnvelope,
} from './helpers/e2e-app';

const EMBED_HEADER = 'X-QUERYPRISM-EMBED-TOKEN';
const MEMBER_PWD = 'Member@1234';

interface ViewResult {
  status: 'success' | 'failed';
  message: string;
  data: { data: Record<string, unknown>[] };
}

const FILTERS = [
  {
    name: 'region',
    label: '区域',
    type: 'enum',
    options: [
      { label: '华东', value: 'east' },
      { label: '华北', value: 'north' },
    ],
  },
  {
    name: 'dyn',
    label: '动态',
    type: 'enum',
    optionSql: {
      datasource: 0,
      sql: 'SELECT DISTINCT region FROM orders ORDER BY 1',
    },
  },
  {
    name: 'd',
    label: '日期',
    type: 'date_range',
    default: ['2026-01-01', '2026-12-31'],
  },
  { name: 'amt', label: '金额', type: 'number_range' },
  { name: 'kw', label: '关键词', type: 'text' },
];

const VIEWS = (datasource: number) => ({
  v1: {
    id: 'v1',
    datasource,
    sql: 'SELECT region, SUM(amount) AS total FROM orders WHERE order_date BETWEEN {{d.start}} AND {{d.end}} AND amount BETWEEN {{amt.min}} AND {{amt.max}} GROUP BY region ORDER BY region',
  },
  v2: {
    id: 'v2',
    datasource,
    sql: 'SELECT COUNT(*) AS n FROM orders WHERE region = {{region}}',
  },
  v3: { id: 'v3', datasource, sql: 'SELECT {{nope}} AS x' },
  text: { id: 'text', propValue: 'hello' },
});

describe('Dashboard SQL views + filters (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let token: string;
  let memberToken: string;
  let defaultOid: number;
  let tempDbPath: string;
  let dsId: number;
  let dsName: string;
  let dashboardId: number;

  const api = () => request(app.getHttpServer());
  const post = (path: string, body: unknown, tok = token) =>
    api().post(path).set(TOKEN_HEADER, tok).send(body);

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    token = await login(app);
    const me = (await api().get('/api/v1/user/info').set(TOKEN_HEADER, token))
      .body as ApiEnvelope<{ id: number; oid: number }>;
    defaultOid = me.data.oid;

    const account = `e2e-filter-member-${Date.now()}`;
    await post('/api/v1/user', {
      account,
      password: MEMBER_PWD,
      name: 'Filter Member',
      oid: defaultOid,
    });
    memberToken = (
      (
        await api()
          .post('/api/v1/login/access-token')
          .send({ username: account, password: MEMBER_PWD })
      ).body as ApiEnvelope<{ access_token: string }>
    ).data.access_token;

    // a fresh sqlite with one table the views query
    tempDbPath = `/tmp/test-dashboard-filters-${Date.now()}.db`;
    const db = new Database(tempDbPath);
    db.exec(
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT, amount REAL, order_date TEXT)',
    );
    db.exec(
      "INSERT INTO orders (id, region, amount, order_date) VALUES (1, 'east', 10, '2026-01-05')",
    );
    db.exec(
      "INSERT INTO orders (id, region, amount, order_date) VALUES (2, 'east', 20, '2026-02-05')",
    );
    db.exec(
      "INSERT INTO orders (id, region, amount, order_date) VALUES (3, 'north', 5, '2026-01-05')",
    );
    db.close();
    const configuration = encryptFrontendConfig({ db: tempDbPath });

    dsName = uniqueName('e2e-filter-ds');
    const added = await post('/api/v1/datasource/add', {
      name: dsName,
      description: 'e2e dashboard filters',
      type: 'sqlite',
      configuration,
    });
    dsId = (added.body as ApiEnvelope<{ id: number }>).data.id;
    const chosen = await post(`/api/v1/datasource/chooseTables/${dsId}`, [
      { table_name: 'orders', table_comment: '订单' },
    ]);
    expect(chosen.status).toBe(200);

    // the dynamic enum's option SQL runs against this datasource
    const filters = FILTERS.map((f) =>
      f.name === 'dyn'
        ? { ...f, optionSql: { ...f.optionSql, datasource: dsId } }
        : f,
    );
    const created = await post('/api/v1/dashboard/create_canvas', {
      name: uniqueName('e2e-filter-dash'),
      pid: 'root',
      node_type: 'leaf',
      component_data: JSON.stringify([
        { id: 'v1', component: 'SQView' },
        { id: 'v2', component: 'SQView' },
        { id: 'v3', component: 'SQView' },
        { id: 'text', component: 'SQText' },
      ]),
      canvas_style_data: JSON.stringify({}),
      canvas_view_info: JSON.stringify(VIEWS(dsId)),
      filters: JSON.stringify(filters),
    });
    expect(created.status).toBe(200);
    const row = (created.body as ApiEnvelope<{ id: number; filters: string }>)
      .data;
    dashboardId = row.id;
    expect(JSON.parse(row.filters)).toEqual(filters);
  });

  afterAll(async () => {
    // deleting the dashboard removes its embed links in the same transaction
    await api()
      .delete(`/api/v1/dashboard/delete_resource/${dashboardId}/x`)
      .set(TOKEN_HEADER, token);
    await api()
      .post(`/api/v1/datasource/delete/${dsId}/${encodeURIComponent(dsName)}`)
      .set(TOKEN_HEADER, token);
    await app.close();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  });

  const load = (params?: Record<string, unknown>, tok = token) =>
    post('/api/v1/dashboard/load_resource', { id: dashboardId, params }, tok);
  const query = (
    params: Record<string, unknown>,
    component_ids?: string[],
    tok = token,
  ) =>
    post(
      '/api/v1/dashboard/query_views',
      { id: dashboardId, params, component_ids },
      tok,
    );
  const viewsOf = (res: request.Response) =>
    (
      res.body as ApiEnvelope<{
        views: Record<string, ViewResult>;
        params: Record<string, unknown>;
      }>
    ).data;

  it('refuses filter definitions a viewer could not use', async () => {
    const bad = await post('/api/v1/dashboard/create_canvas', {
      name: uniqueName('e2e-filter-bad'),
      pid: 'root',
      node_type: 'leaf',
      component_data: '[]',
      canvas_style_data: '{}',
      canvas_view_info: '{}',
      filters: JSON.stringify([
        {
          name: 'a',
          label: 'A',
          type: 'enum',
          options: [{ label: 'x', value: 'x' }],
        },
        { name: 'a', label: 'B', type: 'text' },
      ]),
    });
    expect(bad.status).toBe(400);
    const badJson = await post('/api/v1/dashboard/create_canvas', {
      name: uniqueName('e2e-filter-bad'),
      pid: 'root',
      node_type: 'leaf',
      component_data: '[]',
      canvas_style_data: '{}',
      canvas_view_info: '{}',
      filters: 'not json',
    });
    expect(badJson.status).toBe(400);
  });

  it('load_resource without params resolves defaults and substitutes them', async () => {
    const res = await load();
    expect(res.status).toBe(200);
    const data = (
      res.body as ApiEnvelope<{
        filters: string;
        resolved_params: Record<string, unknown>;
        canvas_view_info: string;
      }>
    ).data;
    expect(JSON.parse(data.filters)).toHaveLength(FILTERS.length);
    expect(data.resolved_params).toEqual({ d: ['2026-01-01', '2026-12-31'] });
    const views = JSON.parse(data.canvas_view_info) as Record<
      string,
      ViewResult
    >;
    // amt has no value → NULL → BETWEEN NULL AND NULL matches nothing
    expect(views.v1.status).toBe('success');
    expect(views.v1.data.data).toEqual([]);
    // an unknown parameter fails only its own view
    expect(views.v3.status).toBe('failed');
    expect(views.v3.message).toContain('nope');
    expect(views.v2.status).toBe('success');
  });

  it('load_resource with params: null answers like a request without params', async () => {
    // a JSON null reached resolveParamValues as null and died on null[name]
    // (post's third argument — the session token — defaults to the login one)
    const res = await post('/api/v1/dashboard/load_resource', {
      id: dashboardId,
      params: null,
    });
    expect(res.status).toBe(200);
    const data = (
      res.body as ApiEnvelope<{ resolved_params: Record<string, unknown> }>
    ).data;
    expect(data.resolved_params).toEqual({ d: ['2026-01-01', '2026-12-31'] });
  });

  it('load_resource with params substitutes them (enum quoted, numbers bare, dates)', async () => {
    const res = await load({
      region: 'east',
      amt: [0, 100],
      d: ['2026-01-01', '2026-01-31'],
    });
    const data = (
      res.body as ApiEnvelope<{
        resolved_params: Record<string, unknown>;
        canvas_view_info: string;
      }>
    ).data;
    expect(data.resolved_params).toEqual({
      region: 'east',
      amt: [0, 100],
      d: ['2026-01-01', '2026-01-31'],
    });
    const views = JSON.parse(data.canvas_view_info) as Record<
      string,
      ViewResult
    >;
    expect(views.v1.data.data).toEqual([
      { region: 'east', total: 10 },
      { region: 'north', total: 5 },
    ]);
    expect(views.v2.data.data).toEqual([{ n: 2 }]);
  });

  it('query_views re-runs the asked views with the values and persists nothing', async () => {
    const res = await query({ region: 'north', amt: [0, 100] }, ['v2']);
    expect(res.status).toBe(200);
    const data = viewsOf(res);
    expect(Object.keys(data.views)).toEqual(['v2']);
    expect(data.views.v2).toEqual({
      status: 'success',
      message: '',
      data: { data: [{ n: 1 }] },
    });
    expect(data.params).toEqual({
      region: 'north',
      amt: [0, 100],
      d: ['2026-01-01', '2026-12-31'],
    });
    // a value outside a static option list fails the view with a clear reason
    const bad = viewsOf(await query({ region: 'west' }, ['v2']));
    expect(bad.views.v2.status).toBe('failed');
    expect(bad.views.v2.message).toContain('west');
    // nothing was written: the next load without params is back to defaults
    const again = (await load()).body as ApiEnvelope<{
      resolved_params: Record<string, unknown>;
    }>;
    expect(again.data.resolved_params).toEqual({
      d: ['2026-01-01', '2026-12-31'],
    });
  });

  it('query_views is creator-only', async () => {
    const res = await query({ region: 'east' }, undefined, memberToken);
    expect(res.status).toBe(403);
  });

  it('test_sql substitutes, executes read-only, and 400s on a bad parameter or statement', async () => {
    const ok = await post('/api/v1/dashboard/test_sql', {
      datasource: dsId,
      sql: 'SELECT {{region}} AS r, {{amt.min}} AS lo',
      filters: FILTERS,
      params: { region: 'east', amt: ['5', 50] },
    });
    expect(ok.status).toBe(200);
    expect(
      (ok.body as ApiEnvelope<Record<string, unknown>>).data,
    ).toMatchObject({
      fields: ['r', 'lo'],
      data: [{ r: 'east', lo: 5 }],
      sql: "SELECT 'east' AS r, 5 AS lo",
    });
    // any member of the workspace may run it
    const asMember = await post(
      '/api/v1/dashboard/test_sql',
      { datasource: dsId, sql: 'SELECT 1 AS one' },
      memberToken,
    );
    expect(asMember.status).toBe(200);
    // a parameter outside its options → 400 before any query
    const badParam = await post('/api/v1/dashboard/test_sql', {
      datasource: dsId,
      sql: 'SELECT {{region}} AS r',
      filters: FILTERS,
      params: { region: 'west' },
    });
    expect(badParam.status).toBe(400);
    // error bodies are plain text (the HTTP protocol of this API)
    expect(badParam.text).toContain('west');
    // the read-only gate still applies to the final statement
    const mutating = await post('/api/v1/dashboard/test_sql', {
      datasource: dsId,
      sql: 'DELETE FROM orders',
    });
    expect(mutating.status).toBe(400);
    const driverError = await post('/api/v1/dashboard/test_sql', {
      datasource: dsId,
      sql: 'SELECT * FROM no_such_table',
    });
    expect(driverError.status).toBe(400);
  });

  it('filter_options returns static options as stored and runs the option SQL for dynamic ones', async () => {
    const stat = await post('/api/v1/dashboard/filter_options', {
      id: dashboardId,
      name: 'region',
    });
    expect((stat.body as ApiEnvelope<unknown>).data).toEqual(
      FILTERS[0].options,
    );
    const dyn = await post('/api/v1/dashboard/filter_options', {
      id: dashboardId,
      name: 'dyn',
    });
    expect((dyn.body as ApiEnvelope<unknown>).data).toEqual([
      { label: 'east', value: 'east' },
      { label: 'north', value: 'north' },
    ]);
    const unknown = await post('/api/v1/dashboard/filter_options', {
      id: dashboardId,
      name: 'zzz',
    });
    expect(unknown.status).toBe(400);
    const foreign = await post(
      '/api/v1/dashboard/filter_options',
      { id: dashboardId, name: 'region' },
      memberToken,
    );
    expect(foreign.status).toBe(403);
  });

  it('embed: content carries the filters without their option SQL; query + filter_options run as the link', async () => {
    const link = (
      await post('/api/v1/dashboard/embed', {
        dashboard_id: dashboardId,
        name: 'filters link',
      })
    ).body as ApiEnvelope<{ token: string }>;
    const linkToken = link.data.token;
    const sess = (
      await api().post(`/api/v1/embed/dashboard/${linkToken}/session`).send({})
    ).body as ApiEnvelope<{ access_token: string }>;
    const access = sess.data.access_token;

    const contentRes = await api()
      .get(`/api/v1/embed/dashboard/${linkToken}/content`)
      .set(EMBED_HEADER, access);
    expect(contentRes.status).toBe(200);
    const content = (
      contentRes.body as ApiEnvelope<{
        filters: string;
        resolved_params: Record<string, unknown>;
        canvas_view_info: string;
      }>
    ).data;
    const filters = JSON.parse(content.filters) as Array<
      Record<string, unknown>
    >;
    expect(filters.map((f) => f.name)).toEqual(FILTERS.map((f) => f.name));
    expect(JSON.stringify(filters)).not.toContain('optionSql');
    // the dynamic enum is flagged so the anonymous page asks for its options
    expect(filters.find((f) => f.name === 'dyn')?.dynamic).toBe(true);
    expect(filters.find((f) => f.name === 'region')?.dynamic).toBeUndefined();
    expect(content.resolved_params).toEqual({
      d: ['2026-01-01', '2026-12-31'],
    });
    const views = JSON.parse(content.canvas_view_info) as Record<
      string,
      ViewResult
    >;
    expect(views.v2).not.toHaveProperty('sql');
    // a failed view reports the generic message, never the parameter name
    expect(views.v3.status).toBe('failed');
    expect(views.v3.message).not.toContain('nope');

    const queryRes = await api()
      .post(`/api/v1/embed/dashboard/${linkToken}/query`)
      .set(EMBED_HEADER, access)
      .send({
        params: { region: 'east', amt: [0, 100] },
        component_ids: ['v2'],
      });
    expect(queryRes.status).toBe(200);
    const q = (
      queryRes.body as ApiEnvelope<{
        views: Record<string, ViewResult>;
        params: unknown;
      }>
    ).data;
    expect(q.views.v2.data.data).toEqual([{ n: 2 }]);
    expect(q.params).toEqual({
      region: 'east',
      amt: [0, 100],
      d: ['2026-01-01', '2026-12-31'],
    });

    const options = await api()
      .post(`/api/v1/embed/dashboard/${linkToken}/filter_options`)
      .set(EMBED_HEADER, access)
      .send({ name: 'dyn' });
    expect((options.body as ApiEnvelope<unknown>).data).toEqual([
      { label: 'east', value: 'east' },
      { label: 'north', value: 'north' },
    ]);
    // no session → 401, nothing runs
    expect(
      (
        await api()
          .post(`/api/v1/embed/dashboard/${linkToken}/query`)
          .send({ params: {} })
      ).status,
    ).toBe(401);
    // the link belongs to the dashboard; afterAll deletes the dashboard,
    // which removes the link in the same transaction
    expect(await prisma.dashboardEmbed.count({ where: { dashboardId } })).toBe(
      1,
    );
  });
});
