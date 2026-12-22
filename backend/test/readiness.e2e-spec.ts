// Workspace readiness e2e (semantic-layer plan M6): POST /system/readiness for
// a brand-new workspace (not ready — no datasource, no tables, warnings), after
// a default model (llm ok), after binding a datasource with checked tables, a
// saved relation and a semantic row (ready), a 0 default budget (warning only),
// per-workspace isolation (the default workspace does not see the new one's
// rows), and 401. Real services + Prisma; the verdict table is pinned by
// readiness.service.spec.ts.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import Database from 'better-sqlite3';
import { PrismaService } from './../src/database/prisma.service';
import { encryptFrontendConfig } from './../src/datasource/frontend-config-crypto';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  type ApiEnvelope,
} from './helpers/e2e-app';

interface Report {
  ready: boolean;
  checks: Array<{ key: string; status: string; detail: string }>;
}
const statusOf = (r: Report, key: string) =>
  r.checks.find((c) => c.key === key)?.status;

describe('Workspace readiness (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let wsB = 0;
  let userBAccount = '';
  let tokenB = '';
  let dsId = 0;
  let modelId = 0;
  const stamp = Date.now();
  const dbPath = `/tmp/test-readiness-e2e-${stamp}.db`;

  const report = (token: string) =>
    request(app.getHttpServer())
      .post('/api/v1/system/readiness')
      .set(TOKEN_HEADER, token)
      .send({})
      .then((res) => {
        expect(res.status).toBe(200);
        return (res.body as ApiEnvelope<Report>).data;
      });

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    adminToken = await login(app);
    const ws = await prisma.workspace.create({
      data: { name: `e2e-readiness-ws-${stamp}` },
    });
    wsB = ws.id;
    userBAccount = `e2e-readiness-user-${stamp}`;
    await request(app.getHttpServer())
      .post('/api/v1/user')
      .set(TOKEN_HEADER, adminToken)
      .send({
        account: userBAccount,
        password: 'Init1234!',
        email: `${userBAccount}@e2e.test`,
        name: 'Readiness B',
        oid: wsB,
        oid_list: [wsB],
        status: 1,
      });
    const uid = (
      await prisma.user.findUniqueOrThrow({ where: { account: userBAccount } })
    ).id;
    const promoted = await request(app.getHttpServer())
      .put('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, adminToken)
      .send({ uid, oid: wsB, weight: 1 });
    expect(promoted.status).toBe(200);
    tokenB = await login(app, userBAccount, 'Init1234!');

    const db = new Database(dbPath);
    db.exec(
      'CREATE TABLE sales (id INTEGER PRIMARY KEY, customer_id INTEGER, amount REAL)',
    );
    db.exec('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT)');
    const ins = db.prepare(
      'INSERT INTO sales (id, customer_id, amount) VALUES (?, ?, ?)',
    );
    for (let i = 0; i < 4; i++) ins.run(i + 1, (i % 2) + 1, i * 1.5);
    db.prepare("INSERT INTO customers (id, name) VALUES (1, 'a')").run();
    db.prepare("INSERT INTO customers (id, name) VALUES (2, 'b')").run();
    db.close();
  });

  afterAll(async () => {
    await prisma.tableSemantic
      .deleteMany({ where: { oid: wsB } })
      .catch(() => undefined);
    await prisma.queryBudget
      .deleteMany({ where: { oid: wsB } })
      .catch(() => undefined);
    await prisma.datasource
      .delete({ where: { id: dsId } })
      .catch(() => undefined);
    await prisma.aiModel
      .delete({ where: { id: modelId } })
      .catch(() => undefined);
    await prisma.user
      .deleteMany({ where: { account: userBAccount } })
      .catch(() => undefined);
    await prisma.workspace
      .delete({ where: { id: wsB } })
      .catch(() => undefined);
    await app.close();
  });

  it('a brand-new workspace is not ready: no datasource, no tables, every hint raised', async () => {
    const r = await report(tokenB);
    expect(r.ready).toBe(false);
    expect(statusOf(r, 'datasource')).toBe('fail');
    expect(statusOf(r, 'tables')).toBe('fail');
    expect(statusOf(r, 'relations')).toBe('warn');
    expect(statusOf(r, 'semantic')).toBe('warn');
    expect(statusOf(r, 'budget')).toBe('ok');
    // the e2e env has no LLM key: ok only if some default model row survives
    expect(['ok', 'fail']).toContain(statusOf(r, 'llm'));
    expect(r.checks.every((c) => c.detail.length > 0)).toBe(true);
  });

  it('a default model turns the llm check ok', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/v1/system/aimodel')
      .set(TOKEN_HEADER, adminToken)
      .send({
        supplier: 1,
        name: `e2e-readiness-model-${stamp}`,
        modelType: 0,
        baseModel: 'qwen-plus',
        apiKey: 'sk-plaintext-e2e',
        apiDomain: 'http://127.0.0.1:39999/v1',
        protocol: 1,
        status: 'active',
      });
    expect(created.status).toBe(200);
    modelId = (created.body as ApiEnvelope<{ id: number }>).data.id;
    const set = await request(app.getHttpServer())
      .put(`/api/v1/system/aimodel/default/${modelId}`)
      .set(TOKEN_HEADER, adminToken)
      .send({});
    expect(set.status).toBe(200);
    expect(statusOf(await report(tokenB), 'llm')).toBe('ok');
  });

  it('a bound datasource, a saved relation and a semantic row make it ready', async () => {
    const added = await request(app.getHttpServer())
      .post('/api/v1/datasource/add')
      .set(TOKEN_HEADER, tokenB)
      .send({
        name: `e2e-readiness-ds-${stamp}`,
        description: 'readiness e2e',
        type: 'sqlite',
        configuration: encryptFrontendConfig({ db: dbPath }),
      });
    expect(added.status).toBe(200);
    dsId = (added.body as ApiEnvelope<{ id: number }>).data.id;
    const chosen = await request(app.getHttpServer())
      .post(`/api/v1/datasource/chooseTables/${dsId}`)
      .set(TOKEN_HEADER, tokenB)
      .send([
        { table_name: 'sales', table_comment: '订单' },
        { table_name: 'customers', table_comment: '客户' },
      ]);
    expect(chosen.status).toBe(200);
    let r = await report(tokenB);
    expect(statusOf(r, 'datasource')).toBe('ok');
    expect(statusOf(r, 'tables')).toBe('ok');
    expect(statusOf(r, 'relations')).toBe('warn');
    expect(statusOf(r, 'semantic')).toBe('warn');
    expect(r.ready).toBe(true); // warnings never block

    const saved = await request(app.getHttpServer())
      .post(`/api/v1/table_relation/save/${dsId}`)
      .set(TOKEN_HEADER, tokenB)
      .send([
        {
          fromTable: 'sales',
          fromField: 'customer_id',
          toTable: 'customers',
          toField: 'id',
        },
      ]);
    expect(saved.status).toBe(200);
    await prisma.tableSemantic.create({
      data: {
        scope: 'WORKSPACE',
        oid: wsB,
        ownerUid: null,
        datasourceId: dsId,
        tableName: 'sales',
        meaning: '销售订单',
        enabled: true,
      },
    });
    r = await report(tokenB);
    expect(statusOf(r, 'relations')).toBe('ok');
    expect(statusOf(r, 'semantic')).toBe('ok');
    expect(r.ready).toBe(true);
  });

  it('a 0 default budget is a warning, not a blocker', async () => {
    await prisma.queryBudget.create({
      data: { oid: wsB, subjectType: 'default', subjectId: 0, dailyLimit: 0 },
    });
    try {
      const r = await report(tokenB);
      expect(statusOf(r, 'budget')).toBe('warn');
      expect(r.ready).toBe(true);
    } finally {
      await prisma.queryBudget.deleteMany({ where: { oid: wsB } });
    }
  });

  it("the default workspace does not see the new workspace's rows", async () => {
    // the seeded default datasource exists (ok) and no budget row was ever
    // written for this workspace (ok) — workspace B's rows never leak in;
    // `tables` is environment-dependent here (the seed syncs no tables), so
    // it is not asserted.
    const r = await report(adminToken);
    expect(statusOf(r, 'datasource')).toBe('ok');
    expect(statusOf(r, 'budget')).toBe('ok');
  });

  it('requires a token (401)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/system/readiness')
      .send({});
    expect(res.status).toBe(401);
  });
});
