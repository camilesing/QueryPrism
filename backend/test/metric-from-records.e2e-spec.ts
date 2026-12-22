// Atomic metrics from 👍'd answers e2e (semantic-layer plan M8):
// POST /system/metric/propose-from-records over a live SQLite datasource with
// real feedback rows: authority (403 / 404 / 401), the merged proposals with
// their evidence, the unparsable count, exclusion of an existing atomic metric
// after the usual accept route, and the governance write (version 1).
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
import { SEED } from './helpers/seed';
import {
  createTestUser,
  createTestWorkspace,
  type TestUser,
} from './helpers/factories';

interface Proposal {
  kind: 'metric';
  field: string;
  table_name: string;
  metric: { name: string; code: string; aggregation: string };
  evidence: { record_ids: number[]; count: number };
  reason: string;
}
interface ProposalData {
  datasource_id: number;
  scanned: number;
  skipped: number;
  suggestions: Proposal[];
}

describe('Atomic metrics from 👍 answers (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let member: TestUser;
  let outsider: TestUser;
  let wsB = 0;
  let dsId = 0;
  let chatId = 0;
  const stamp = Date.now();
  const dbPath = `/tmp/test-liked-metrics-e2e-${stamp}.db`;

  const propose = (token: string, body: Record<string, unknown>) =>
    request(app.getHttpServer())
      .post('/api/v1/system/metric/propose-from-records')
      .set(TOKEN_HEADER, token)
      .send(body);

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    adminToken = await login(app);
    member = await createTestUser(app, adminToken, {
      name: 'Liked Metrics Member',
    });
    wsB = await createTestWorkspace(app, adminToken, `e2e-liked-ws-${stamp}`);
    outsider = await createTestUser(app, adminToken, {
      name: 'Liked Outsider',
      oid: wsB,
    });
    // a workspace admin of B: passes WsAdminGuard, still foreign to datasource A
    // (the weight rides in the JWT, so the token is minted AFTER promoting)
    const promoted = await request(app.getHttpServer())
      .put('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, adminToken)
      .send({ uid: outsider.uid, oid: wsB, weight: 1 });
    expect(promoted.status).toBe(200);

    const db = new Database(dbPath);
    db.exec('CREATE TABLE sales (id INTEGER PRIMARY KEY, amount REAL)');
    db.exec('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO sales (id, amount) VALUES (1, 2.5)').run();
    db.prepare("INSERT INTO customers (id, name) VALUES (1, 'a')").run();
    db.close();
    const created = await request(app.getHttpServer())
      .post('/api/v1/datasource/add')
      .set(TOKEN_HEADER, adminToken)
      .send({
        name: `e2e-liked-ds-${stamp}`,
        description: 'liked metrics e2e',
        type: 'sqlite',
        configuration: encryptFrontendConfig({ db: dbPath }),
      });
    expect(created.status).toBe(200);
    dsId = (created.body as ApiEnvelope<{ id: number }>).data.id;
    const chosen = await request(app.getHttpServer())
      .post(`/api/v1/datasource/chooseTables/${dsId}`)
      .set(TOKEN_HEADER, adminToken)
      .send([
        { table_name: 'sales', table_comment: '订单' },
        { table_name: 'customers', table_comment: '客户' },
      ]);
    expect(chosen.status).toBe(200);

    // a chat bound to the datasource with four 👍'd records
    chatId = (
      await prisma.chat.create({
        data: {
          oid: SEED.defaultWorkspace.id,
          createBy: SEED.admin.id,
          title: 'liked metrics e2e',
          datasourceId: dsId,
        },
        select: { id: true },
      })
    ).id;
    const sqls = [
      'SELECT SUM(amount) FROM sales',
      'SELECT id, SUM(amount) AS total FROM sales GROUP BY id',
      'SELECT COUNT(DISTINCT id) FROM customers',
      'SELECT FROM WHERE',
      'SELECT MAX(amount) FROM sales', // 👎'd → never read
    ];
    for (const [i, sql] of sqls.entries()) {
      const rec = await prisma.chatRecord.create({
        data: {
          chatId,
          oid: SEED.defaultWorkspace.id,
          createBy: SEED.admin.id,
          question: `q${i}`,
          sql,
        },
        select: { id: true },
      });
      await prisma.chatFeedback.create({
        data: {
          oid: SEED.defaultWorkspace.id,
          recordId: rec.id,
          uid: SEED.admin.id,
          rating: sql.includes('MAX') ? -1 : 1,
        },
      });
    }
  });

  afterAll(async () => {
    await prisma.chat.delete({ where: { id: chatId } }).catch(() => undefined);
    await prisma.metricDef
      .deleteMany({
        where: {
          oid: SEED.defaultWorkspace.id,
          code: { in: ['amount_sum', 'id_count_distinct'] },
        },
      })
      .catch(() => undefined);
    await prisma.datasource
      .delete({ where: { id: dsId } })
      .catch(() => undefined);
    await prisma.user
      .deleteMany({
        where: { account: { in: [member.account, outsider.account] } },
      })
      .catch(() => undefined);
    await request(app.getHttpServer())
      .delete(`/api/v1/system/workspace/${wsB}`)
      .set(TOKEN_HEADER, adminToken)
      .catch(() => undefined);
    await app.close();
  });

  it("rejects a plain member (403), another workspace's admin (404) and an anonymous call (401)", async () => {
    expect((await propose(member.token, { datasource_id: dsId })).status).toBe(
      403,
    );
    expect(
      (await propose(outsider.token, { datasource_id: dsId })).status,
    ).toBe(404);
    expect(
      (
        await request(app.getHttpServer())
          .post('/api/v1/system/metric/propose-from-records')
          .send({ datasource_id: dsId })
      ).status,
    ).toBe(401);
  });

  it('proposes the merged aggregates with their evidence and counts the unparsable record', async () => {
    const res = await propose(adminToken, { datasource_id: dsId });
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<ProposalData>).data;
    expect(data.scanned).toBe(4); // the 👎'd record is never read
    expect(data.skipped).toBe(1);
    expect(data.suggestions).toHaveLength(2);
    const [sum, count] = data.suggestions;
    expect(sum).toMatchObject({
      kind: 'metric',
      field: 'amount',
      table_name: 'sales',
      metric: { aggregation: 'SUM', code: 'amount_sum' },
      evidence: { count: 2 },
    });
    expect(sum.reason.length).toBeGreaterThan(0);
    expect(count).toMatchObject({
      field: 'id',
      table_name: 'customers',
      metric: { aggregation: 'COUNT_DISTINCT', code: 'id_count_distinct' },
      evidence: { count: 1 },
    });
  });

  it('accepting through the usual route writes the atomic metric at version 1 and drops it from later proposals', async () => {
    const accepted = await request(app.getHttpServer())
      .post('/api/v1/system/semantic/propose/accept')
      .set(TOKEN_HEADER, adminToken)
      .send({
        items: [
          {
            datasource_id: dsId,
            table_name: 'sales',
            field_name: 'amount',
            kind: 'metric',
            metric_name: 'amount_sum',
            aggregation: 'SUM',
          },
        ],
      });
    expect(accepted.status).toBe(200);
    const out = (
      accepted.body as ApiEnvelope<{ accepted: unknown[]; failed: unknown[] }>
    ).data;
    expect(out.accepted).toHaveLength(1);
    expect(out.failed).toEqual([]);
    const def = await prisma.metricDef.findFirst({
      where: {
        oid: SEED.defaultWorkspace.id,
        kind: 'atomic',
        code: 'amount_sum',
      },
      include: { versions: true },
    });
    expect(def).not.toBeNull();
    expect(def!.version).toBe(1);
    expect(def!.definition).toMatchObject({
      datasource_id: dsId,
      table_name: 'sales',
      field_name: 'amount',
      aggregation: 'SUM',
    });
    expect(def!.versions.map((v) => v.version)).toEqual([1]);
    const again = (await propose(adminToken, { datasource_id: dsId }))
      .body as ApiEnvelope<ProposalData>;
    expect(again.data.suggestions.map((s) => s.metric.code)).toEqual([
      'id_count_distinct',
    ]);
  });
});
