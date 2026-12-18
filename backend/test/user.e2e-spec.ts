// User e2e — Phase 10 §85/§88. Covers all 18 routes of the rewritten
// user.controller against the real AppModule + real Prisma:
//   - mgmt pager returns {items, total} with snake_case rows (oid_list derived
//     from the UserWs include, create_time/update_time ISO, Int status/origin)
//   - mgmt CRUD (POST/PUT/PATCH/DELETE) returns snake_case via toUserSnake
//   - self-service routes (GET /ws, PUT /language, PUT /pwd, PUT /ws/:oid)
//     use @CurrentUser rather than :id path params
//   - PATCH /user/pwd/:id resets to the default password ('123456'); GET
//     /user/defaultPwd returns the same constant
//   - batchImport (multipart xlsx) returns {successCount, errorCount, dataKey};
//     failed rows produce a downloadable + clearable error workbook
//
// Order-independence: the CRUD cases provision the user they act on per case
// (through POST /user — the route under test) with run-unique accounts, and
// afterEach removes every created row, so no case relies on the create case
// having run before it and the password chain (reset → change → wrong old →
// language) each starts from a fresh user's initial password.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from '../src/database/prisma.service';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  uniqueName,
  type ApiEnvelope,
} from './helpers/e2e-app';
import ExcelJS from 'exceljs';
import { SEED } from './helpers/seed';

interface UserSnake {
  id: number;
  account: string;
  name: string | null;
  email: string | null;
  oid: number;
  oid_list: number[];
  status: number;
  origin: number;
  language: string;
  system_variables: unknown;
  create_time: string;
  update_time: string;
}

/** Build a 2-row xlsx (header + one data row) for the batchImport multipart
 *  upload. The account is timestamp-suffixed so it never collides. */
async function buildImportXlsx(account: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('users');
  ws.columns = [
    { header: 'account', key: 'account', width: 20 },
    { header: 'password', key: 'password', width: 20 },
    { header: 'email', key: 'email', width: 30 },
    { header: 'language', key: 'language', width: 12 },
    { header: 'oid', key: 'oid', width: 8 },
  ];
  ws.addRow({
    account,
    password: 'Imp1234!',
    email: 'imp@example.com',
    language: 'zh-CN',
    oid: SEED.defaultWorkspace.id,
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('User mgmt + self-service (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let token: string;

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    token = await login(app);
  });

  afterAll(async () => {
    await app.close();
  });

  // ─── self-service (admin, pristine) ───────────────────────────────────

  it('GET /user/info returns camelCase UserInfo (9b auth shape, not snake)', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/user/info')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<Record<string, unknown>>;
    expect(body.code).toBe(0);
    expect(body.data.account).toBe(SEED.admin.account);
    expect(body.data.name).toBe(SEED.admin.name);
    expect(typeof body.data.id).toBe('number');
    expect(typeof body.data.oid).toBe('number');
    expect(typeof body.data.origin).toBe('number');
    expect(typeof body.data.exp).toBe('number');
  });

  it('GET /user/ws returns [{id, name}] workspace options', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/user/ws')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<{ id: number; name: string }[]>;
    expect(body.code).toBe(0);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeGreaterThan(0);
    expect(typeof body.data[0].id).toBe('number');
    expect(typeof body.data[0].name).toBe('string');
    expect(body.data.some((w) => w.name === 'default')).toBe(true);
  });

  it('PUT /user/ws/:oid switches to a member workspace (admin→default 1)', async () => {
    const res = await request(app.getHttpServer())
      .put('/api/v1/user/ws/1')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
  });

  it('PUT /user/ws/:oid 404s for a non-member workspace', async () => {
    const res = await request(app.getHttpServer())
      .put('/api/v1/user/ws/999999')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(404);
  });

  // ─── mgmt stubs ───────────────────────────────────────────────────────

  it('GET /user/defaultPwd returns the default password string', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/user/defaultPwd')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<string>;
    expect(body.code).toBe(0);
    expect(body.data).toBe('123456');
  });

  it('GET /user/template downloads an xlsx blob', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/user/template')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/spreadsheetml/);
    expect(res.headers['content-disposition']).toMatch(/user-template\.xlsx/);
    // supertest exposes the binary body via res.text (latin1) — assert it's
    // non-empty (the xlsx zip starts with the PK magic bytes 0x50 0x4b).
    expect((res.text ?? '').length).toBeGreaterThan(0);
  });

  it('GET /user/errorRecord/:key 404s for an unknown key', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/user/errorRecord/none')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(404);
  });

  it('GET /user/clearErrorRecord/:key is idempotent', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/user/clearErrorRecord/none')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
  });

  // ─── mgmt pager ({items, total} + snake) ──────────────────────────────

  it('GET /user/pager/:n/:s returns {items, total} with snake_case rows', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/user/pager/1/20')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<{ items: UserSnake[]; total: number }>;
    expect(body.code).toBe(0);
    expect(typeof body.data.total).toBe('number');
    expect(Array.isArray(body.data.items)).toBe(true);
    expect(body.data.items.length).toBeGreaterThan(0);
    const u = body.data.items[0];
    // snake fields present
    expect(typeof u.id).toBe('number');
    expect(typeof u.account).toBe('string');
    expect(Array.isArray(u.oid_list)).toBe(true);
    expect(typeof u.status).toBe('number');
    expect(typeof u.origin).toBe('number');
    expect(typeof u.create_time).toBe('string');
    expect(typeof u.update_time).toBe('string');
    // camelCase fields absent
    expect((u as unknown as Record<string, unknown>).createdAt).toBeUndefined();
    expect(
      (u as unknown as Record<string, unknown>).systemVariables,
    ).toBeUndefined();
  });

  // ─── mgmt CRUD (snake) ────────────────────────────────────────────────

  const createdUserIds: number[] = [];
  let userA: UserSnake | undefined;

  /** POST /user with the case defaults; tracks the id for afterEach. */
  async function createUserA(): Promise<request.Response> {
    const res = await request(app.getHttpServer())
      .post('/api/v1/user')
      .set(TOKEN_HEADER, token)
      .send({
        account: uniqueName('e2e_user_a'),
        password: 'Init1234!',
        email: 'a@example.com',
        name: 'User A',
        oid: SEED.defaultWorkspace.id,
        oid_list: [SEED.defaultWorkspace.id],
        status: 1,
      });
    expect(res.status).toBe(200);
    userA = (res.body as ApiEnvelope<UserSnake>).data;
    createdUserIds.push(userA.id);
    return res;
  }
  /** The case's user, created on first use (fresh per case). */
  async function ensureUserA(): Promise<UserSnake> {
    if (userA === undefined) await createUserA();
    return userA!;
  }

  afterEach(async () => {
    // deleteMany cascades UserWs; idempotent when the case already deleted it
    if (createdUserIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    createdUserIds.length = 0;
    userA = undefined;
  });

  it('POST /user creates a user and returns snake_case', async () => {
    const res = await createUserA();
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<UserSnake>;
    expect(body.code).toBe(0);
    const created = body.data;
    expect(created.account).toMatch(/^e2e_user_a_/);
    expect(created.name).toBe('User A');
    expect(created.oid).toBe(SEED.defaultWorkspace.id);
    expect(created.oid_list).toEqual([SEED.defaultWorkspace.id]);
    expect(created.status).toBe(1);
    expect(created.origin).toBe(0);
    // New users default to English (migration 20261108050000_i18n_default_language).
    expect(created.language).toBe('en');
    expect(typeof created.create_time).toBe('string');
  });

  it('GET /user/:key returns the snake_case user', async () => {
    const a = await ensureUserA();
    const res = await request(app.getHttpServer())
      .get(`/api/v1/user/${a.id}`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<UserSnake>;
    expect(body.data.id).toBe(a.id);
    expect(body.data.account).toBe(a.account);
    expect(body.data.oid_list).toEqual([SEED.defaultWorkspace.id]);
  });

  it('PUT /user (body with id) updates + returns snake_case', async () => {
    const a = await ensureUserA();
    const res = await request(app.getHttpServer())
      .put('/api/v1/user')
      .set(TOKEN_HEADER, token)
      .send({ id: a.id, name: 'User A Renamed', email: 'a2@example.com' });
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<UserSnake>;
    expect(body.data.name).toBe('User A Renamed');
    expect(body.data.email).toBe('a2@example.com');
  });

  it('PUT /user 400s when id is missing from the body', async () => {
    const res = await request(app.getHttpServer())
      .put('/api/v1/user')
      .set(TOKEN_HEADER, token)
      .send({ name: 'no id' });
    expect(res.status).toBe(400);
  });

  it('PATCH /user/status (body {id, status}) toggles + returns snake', async () => {
    const a = await ensureUserA();
    // disable
    const off = await request(app.getHttpServer())
      .patch('/api/v1/user/status')
      .set(TOKEN_HEADER, token)
      .send({ id: a.id, status: 0 });
    expect(off.status).toBe(200);
    expect((off.body as ApiEnvelope<UserSnake>).data.status).toBe(0);
    // re-enable (auth.service rejects status !== 1, so the row is usable again)
    const on = await request(app.getHttpServer())
      .patch('/api/v1/user/status')
      .set(TOKEN_HEADER, token)
      .send({ id: a.id, status: 1 });
    expect(on.status).toBe(200);
    expect((on.body as ApiEnvelope<UserSnake>).data.status).toBe(1);
  });

  it('PATCH /user/pwd/:id resets to the default password', async () => {
    const a = await ensureUserA(); // fresh user: password 'Init1234!'
    const res = await request(app.getHttpServer())
      .patch(`/api/v1/user/pwd/${a.id}`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // the default password ('123456') now logs the user in
    const loginRes = await login(app, a.account, '123456');
    expect(typeof loginRes).toBe('string');
    // the old password no longer works
    const oldLogin = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .send({ username: a.account, password: 'Init1234!' });
    expect(oldLogin.status).toBe(401);
  });

  it('PUT /user/pwd (self) changes the password with {pwd, new_pwd}', async () => {
    const a = await ensureUserA(); // fresh user: password 'Init1234!'
    const userToken = await login(app, a.account, 'Init1234!');
    const res = await request(app.getHttpServer())
      .put('/api/v1/user/pwd')
      .set(TOKEN_HEADER, userToken)
      .send({ pwd: 'Init1234!', new_pwd: 'NewTest1!' });
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // new password works
    const newToken = await login(app, a.account, 'NewTest1!');
    expect(typeof newToken).toBe('string');
    // old password fails
    const oldLogin = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .send({ username: a.account, password: 'Init1234!' });
    expect(oldLogin.status).toBe(401);
  });

  it('PUT /user/pwd (self) 400s on a wrong old password', async () => {
    const a = await ensureUserA();
    const userToken = await login(app, a.account, 'Init1234!');
    const res = await request(app.getHttpServer())
      .put('/api/v1/user/pwd')
      .set(TOKEN_HEADER, userToken)
      .send({ pwd: 'wrong-old-pwd', new_pwd: 'Another1!' });
    expect(res.status).toBe(400);
  });

  it('PUT /user/language (self) updates the current user language', async () => {
    const a = await ensureUserA();
    const userToken = await login(app, a.account, 'Init1234!');
    const before = await request(app.getHttpServer())
      .get(`/api/v1/user/${a.id}`)
      .set(TOKEN_HEADER, token);
    expect((before.body as ApiEnvelope<UserSnake>).data.language).toBe('en');
    const res = await request(app.getHttpServer())
      .put('/api/v1/user/language')
      .set(TOKEN_HEADER, userToken)
      .send({ language: 'zh-CN' });
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // the stored language followed the change (en → zh-CN)
    const after = await request(app.getHttpServer())
      .get(`/api/v1/user/${a.id}`)
      .set(TOKEN_HEADER, token);
    expect((after.body as ApiEnvelope<UserSnake>).data.language).toBe('zh-CN');
  });

  it('POST /user/batchImport (multipart) returns {successCount, errorCount, dataKey}', async () => {
    const buf = await buildImportXlsx(uniqueName('e2e_imp'));
    const res = await request(app.getHttpServer())
      .post('/api/v1/user/batchImport')
      .set(TOKEN_HEADER, token)
      .attach('file', buf, 'users.xlsx');
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<{
      successCount: number;
      errorCount: number;
      dataKey: string | null;
    }>;
    expect(body.code).toBe(0);
    expect(body.data.successCount).toBe(1);
    expect(body.data.errorCount).toBe(0);
    expect(body.data.dataKey).toBeNull();
  });

  it('batchImport writes an error record and serves it until cleared', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('users');
    ws.columns = [
      { header: 'account', key: 'account', width: 20 },
      { header: 'password', key: 'password', width: 20 },
      { header: 'email', key: 'email', width: 30 },
      { header: 'language', key: 'language', width: 12 },
      { header: 'oid', key: 'oid', width: 8 },
    ];
    // row 1: missing account; row 2: missing password
    ws.addRow({
      account: '',
      password: 'x',
      email: '',
      language: 'zh-CN',
      oid: SEED.defaultWorkspace.id,
    });
    ws.addRow({
      account: uniqueName('e2e_bad'),
      password: '',
      email: '',
      language: 'zh-CN',
      oid: SEED.defaultWorkspace.id,
    });
    const buf = Buffer.from(await wb.xlsx.writeBuffer());

    const res = await request(app.getHttpServer())
      .post('/api/v1/user/batchImport')
      .set(TOKEN_HEADER, token)
      .attach('file', buf, 'users.xlsx');
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<{
      successCount: number;
      errorCount: number;
      dataKey: string | null;
    }>;
    expect(body.data.successCount).toBe(0);
    expect(body.data.errorCount).toBe(2);
    expect(body.data.dataKey).toMatch(/^user_.*_error\.xlsx$/);

    const key = body.data.dataKey as string;
    const download = await request(app.getHttpServer())
      .get(`/api/v1/user/errorRecord/${key}`)
      .set(TOKEN_HEADER, token);
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toMatch(/spreadsheetml/);

    const cleared = await request(app.getHttpServer())
      .get(`/api/v1/user/clearErrorRecord/${key}`)
      .set(TOKEN_HEADER, token);
    expect(cleared.status).toBe(200);

    const after = await request(app.getHttpServer())
      .get(`/api/v1/user/errorRecord/${key}`)
      .set(TOKEN_HEADER, token);
    expect(after.status).toBe(404);
  });

  it('POST /user/batchImport 400s without a file', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/user/batchImport')
      .set(TOKEN_HEADER, token);
    // multipart with no file → FileInterceptor yields no file → 400.
    expect(res.status).toBe(400);
  });

  it('DELETE /user (batch body {ids}) removes multiple users', async () => {
    // create B + C (created here, consumed here)
    const mk = async (account: string) => {
      const created = await request(app.getHttpServer())
        .post('/api/v1/user')
        .set(TOKEN_HEADER, token)
        .send({
          account,
          password: 'Init1234!',
          oid: SEED.defaultWorkspace.id,
          oid_list: [SEED.defaultWorkspace.id],
        });
      expect(created.status).toBe(200);
      const row = (created.body as ApiEnvelope<UserSnake>).data;
      createdUserIds.push(row.id);
      return row;
    };
    const userB = await mk(uniqueName('e2e_user_b'));
    const userC = await mk(uniqueName('e2e_user_c'));

    const res = await request(app.getHttpServer())
      .delete('/api/v1/user')
      .set(TOKEN_HEADER, token)
      .send({ ids: [userB.id, userC.id] });
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );

    // confirm gone
    const goneB = await request(app.getHttpServer())
      .get(`/api/v1/user/${userB.id}`)
      .set(TOKEN_HEADER, token);
    expect(goneB.status).toBe(400); // getOne 400s on missing
  });

  it('DELETE /user/:key removes a single user', async () => {
    const a = await ensureUserA();
    const res = await request(app.getHttpServer())
      .delete(`/api/v1/user/${a.id}`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // confirm gone (getOne 400s on a missing row)
    const gone = await request(app.getHttpServer())
      .get(`/api/v1/user/${a.id}`)
      .set(TOKEN_HEADER, token);
    expect(gone.status).toBe(400);
  });
});
