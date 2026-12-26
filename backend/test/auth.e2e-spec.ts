// Phase 9b (§70): auth contract aligned to the frontend.
// - POST /login/access-token: `application/x-www-form-urlencoded` body
//   {username, password} (the xpack stub's queryprismEncrypt is identity, so the
//   backend receives plaintext). Resolves to {access_token, token_type,
//   platform_info} (frontend UserStore.login reads `res.access_token`).
// - Error bodies are plain strings (§60); success envelope is {code:0,msg,data}.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  type ApiEnvelope,
} from './helpers/e2e-app';
import { createTestUser } from './helpers/factories';
import { SEED } from './helpers/seed';
import { PrismaService } from '../src/database/prisma.service';

interface LoginData {
  access_token: string;
  token_type: string;
  platform_info: unknown;
}

// Phase 9b (§70): UserStore.info reads {id(→uid), account, name, oid,
// language, exp, time, weight, origin} — exp/time/weight/origin are Number()'d,
// the rest String()'d. Missing fields break the store (uid='undefined').
interface UserInfoData {
  id: number;
  account: string;
  name: string;
  oid: number;
  language: string;
  exp: number;
  time: number;
  weight: number;
  origin: number;
}

describe('Auth flow (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    app = await bootstrapApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('logs in via POST /login/access-token (form-urlencoded) and returns access_token', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .type('form')
      .send({ username: SEED.admin.account, password: SEED.admin.password });
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<LoginData>;
    expect(body.code).toBe(0);
    expect(typeof body.data.access_token).toBe('string');
    expect(body.data.token_type).toBe('bearer');
  });

  it('rejects wrong credentials with 401', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .type('form')
      .send({ username: SEED.admin.account, password: 'wrong' });
    expect(res.status).toBe(401);
    // Phase 9 (§60): error bodies are plain strings.
    expect(res.text.length).toBeGreaterThan(0); // batch7: was a tautological typeof check
  });

  it('locks an account after 5 wrong passwords: the 6th attempt is 429, right password included (SECX-05)', async () => {
    // a throwaway account — the lock lives for the process, the seeded admin
    // must stay usable for the rest of this spec
    const token = await login(app);
    const member = await createTestUser(app, token, { login: false });
    const attempt = (password: string) =>
      request(app.getHttpServer())
        .post('/api/v1/login/access-token')
        .type('form')
        .send({ username: member.account, password });
    try {
      for (let i = 0; i < 5; i++) {
        expect((await attempt('not-the-password')).status).toBe(401);
      }
      // the 5th failure locked the account: the right password is 429 too
      expect((await attempt(member.password)).status).toBe(429);
      // the admin, never failed, is untouched
      expect((await login(app)).length).toBeGreaterThan(0);
    } finally {
      await app
        .get(PrismaService)
        .user.deleteMany({ where: { id: member.uid } });
    }
  });

  it('rejects malformed login payloads (validation)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .type('form')
      .send({ username: SEED.admin.account }); // missing password
    expect(res.status).toBe(400);
    expect(res.text.length).toBeGreaterThan(0); // batch7: was a tautological typeof check
  });

  it('logs out with a valid token (returns null so frontend falls through to #/login)', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .type('form')
      .send({ username: SEED.admin.account, password: SEED.admin.password });
    const token = (login.body as ApiEnvelope<LoginData>).data.access_token;

    const res = await request(app.getHttpServer())
      .post('/api/v1/login/logout')
      .set(TOKEN_HEADER, `Bearer ${token}`);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<unknown>;
    expect(body.code).toBe(0);
    expect(body.data).toBeNull();
  });

  it('returns user info with name/exp/time/weight/origin (frontend UserStore.info shape)', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .type('form')
      .send({ username: SEED.admin.account, password: SEED.admin.password });
    const token = (login.body as ApiEnvelope<LoginData>).data.access_token;

    const res = await request(app.getHttpServer())
      .get('/api/v1/user/info')
      .set(TOKEN_HEADER, `Bearer ${token}`);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<UserInfoData>;
    expect(body.code).toBe(0);
    expect(body.data.account).toBe(SEED.admin.account);
    expect(body.data.name).toBe(SEED.admin.name); // MVP fallback: name = account
    expect(typeof body.data.id).toBe('number');
    expect(typeof body.data.oid).toBe('number');
    expect(typeof body.data.language).toBe('string');
    expect(typeof body.data.exp).toBe('number');
    expect(typeof body.data.time).toBe('number');
    expect(typeof body.data.weight).toBe('number');
    expect(typeof body.data.origin).toBe('number');
  });
});
