import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  bootstrapApp,
  login,
  TOKEN_HEADER,
  type ApiEnvelope,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';
import { PrismaService } from '../src/database/prisma.service';

describe('Application bootstrap (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    app = await bootstrapApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns a plain-string error body for unknown routes (404)', async () => {
    // Phase 9: error bodies are plain strings (the frontend reads
    // error.response.data.toString()), not the {success,code,message,data} object.
    const res = await request(app.getHttpServer()).get('/');
    expect(res.status).toBe(404);
    expect(res.text.length).toBeGreaterThan(0); // batch7: was a tautological typeof check
    expect(res.text.length).toBeGreaterThan(0);
  });

  it('rejects unauthenticated datasource mutations with 401 (plain-string body)', async () => {
    // Phase 10 §90: DatasourceController now carries class-level JwtAuthGuard.
    // §60: error bodies are plain strings, not the {success,code,message,data}
    // object. (The Phase 2 global-ValidationPipe 400 smoke test is obsolete —
    // there is no global pipe; mutating routes use plain @Body() per §38, and
    // the auth guard fires first anyway.) Authenticated CRUD + the 400-on-
    // missing-id path are covered in datasource.e2e-spec.ts.
    const res = await request(app.getHttpServer())
      .post('/api/v1/datasource/add')
      .send({ name: 'x', type: 'sqlite' });
    expect(res.status).toBe(401);
    expect(res.text.length).toBeGreaterThan(0); // batch7: was a tautological typeof check
    expect(res.text.length).toBeGreaterThan(0);
  });

  it('answers 413 (not 500) for a JSON body over the parser limit (MCPR-03)', async () => {
    // express.json's PayloadTooLargeError reaches the Nest filter as a plain
    // error; it used to come out as a 500 with body-parser's raw text.
    const big = { pad: 'x'.repeat(1024 * 1024) };
    const res = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .send(big);
    expect(res.status).toBe(413);
    expect(res.text).toBe('Request body exceeds the size limit');
  });

  it('answers 415 for a body whose type no parser reads (FUZZ-03 text/plain)', async () => {
    // The parsers skip a text/plain body, the route would see `{}` — on a
    // route without a DTO that was a 500.
    const res = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .set('Content-Type', 'text/plain')
      .send('username=admin');
    expect(res.status).toBe(415);
    expect(res.text).toBe('Unsupported request Content-Type');
  });

  it('parses a +json structured-syntax body, not only application/json (FUZZ-03b)', async () => {
    // vnd.api+json / ld+json / problem+json passed the 415 gate but no parser
    // read them, so the route saw an empty body (400 on test_sql / chat, 500
    // on /system/aimodel). A parsed body reaches the credential check → 401;
    // the unparsed one was the DTO's 400 "username should not be empty".
    const res = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .set('Content-Type', 'application/vnd.api+json')
      .send(JSON.stringify({ username: 'nobody', password: 'x' }));
    expect(res.status).toBe(401);
    expect(res.text).toBe('Incorrect account or password');
  });

  it('answers 400 for a name sent as an object (FUZZ-01 "[object Object]")', async () => {
    // enableImplicitConversion turned {name: {}} into the string
    // "[object Object]" before @IsString() ran, and a workspace was stored
    // under that name; BodyShapeValidationPipe now refuses the collapsed value.
    const token = await login(app);
    const res = await request(app.getHttpServer())
      .post('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token)
      .send({ name: { nested: true } });
    expect(res.status).toBe(400);
    // the seed admin reads zh-CN
    expect(res.text).toBe('name 不能是对象或数组');
    // a well-formed body is unaffected
    const ok = await request(app.getHttpServer())
      .post('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token)
      .send({ name: 'e2e-fuzz-name-' + Date.now() });
    expect(ok.status).toBe(200);
    const created = (ok.body as ApiEnvelope<{ id: number }>).data;
    await app.get(PrismaService).workspace.deleteMany({
      where: { id: created.id },
    });
  });

  it('answers 400 (not 500) for a malformed JSON document (FUZZ-03)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .set('Content-Type', 'application/json')
      .send('{"username": "admin",');
    expect(res.status).toBe(400);
    expect(res.text).toBe('Request body is not valid JSON');
  });

  it('answers 400 (not 500) for an id no DTO filtered (FUZZ-02)', async () => {
    // ParseIntPipe lets 1e20 through and /chat parses with `+id` (NaN): both
    // used to reach Prisma and come back as a 500 with the query text.
    const token = await login(app);
    const big = await request(app.getHttpServer())
      .get('/api/v1/system/aimodel/99999999999999999999')
      .set('X-QUERYPRISM-TOKEN', token);
    // the seed admin reads zh-CN; what matters is the status and that the
    // body carries neither Prisma's text nor a source path
    expect(big.status).toBe(400);
    expect(big.text).not.toMatch(/prisma|invocation|src\//i);
    const nan = await request(app.getHttpServer())
      .get('/api/v1/chat/abc')
      .set('X-QUERYPRISM-TOKEN', token);
    expect(nan.status).toBe(400);
    expect(nan.text).not.toMatch(/prisma|invocation|src\//i);
  });

  it('answers 400 for a bare-array delete body that is not an int array (SYSX-01)', async () => {
    // the global DTO validation cannot see a bare array: `{ids: 1}` used to
    // reach the service and die on `.map` with a 500
    const token = await login(app);
    for (const body of [
      '{"ids":1}',
      '"1,2"',
      '[1e20]',
      '["abc"]',
      '1',
      '{}',
      'null',
    ]) {
      const bad = await request(app.getHttpServer())
        .post('/api/v1/sys_variable/delete')
        .set('X-QUERYPRISM-TOKEN', token)
        .set('Content-Type', 'application/json')
        .send(body);
      expect(bad.status).toBe(400);
    }
    const none = await request(app.getHttpServer())
      .post('/api/v1/sys_variable/delete')
      .set('X-QUERYPRISM-TOKEN', token)
      .send([]);
    expect(none.status).toBe(200);
  });

  it('lists datasources with the success envelope (authenticated)', async () => {
    // Phase 10 §82: list route moved from GET /datasource (RESTful) to
    // GET /datasource/list (action-style) + is now auth-guarded.
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/login/access-token')
      .send({ username: SEED.admin.account, password: SEED.admin.password });
    expect(loginRes.status).toBe(200); // batch7: assert login success
    const token = (loginRes.body as ApiEnvelope<{ access_token: string }>).data
      .access_token;

    const res = await request(app.getHttpServer())
      .get('/api/v1/datasource/list')
      .set('X-QUERYPRISM-TOKEN', token);
    expect(res.status).toBe(200);
    const body = res.body as ApiEnvelope<unknown[]>;
    expect(body).toEqual(
      expect.objectContaining({ success: true, code: 0, msg: 'success' }),
    );
    expect(Array.isArray(body.data)).toBe(true);
  });
});
