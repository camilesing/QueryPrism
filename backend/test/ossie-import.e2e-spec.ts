// Apache Ossie YAML import e2e (semantic-layer plan M5): the API-key
// `/meta/semantic/import` + `/meta/metric/import` routes with `format: 'ossie'`
// or an auto-detected document, the UI route `/system/semantic/import_ossie`,
// per-row authority (a member's key fails WORKSPACE rows), and the 400s. Real
// services + real Prisma over a live SQLite source; the mapping itself is
// pinned by ossie-import.spec.ts.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import Database from 'better-sqlite3';
import { parse as parseYaml } from 'yaml';
import { PrismaService } from './../src/database/prisma.service';
import { encryptFrontendConfig } from './../src/datasource/frontend-config-crypto';
import {
  type ApiEnvelope,
  TOKEN_HEADER,
  bootstrapApp,
  login,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';

interface Summary {
  applied: number;
  by_scope?: Record<string, number>;
  failed: Array<{ row: string; reason: string }>;
}

const OSSIE_YAML = `semantic_model:
  name: shop
  tables:
    - name: sales
      description: 销售订单
      synonyms: [订单表]
      columns:
        - name: region
          description: 销售区域
          synonyms: [区域]
        - name: id
    - name: ghost
      description: no such table
  measures:
    - name: 订单总额
      description: 所有订单金额之和
      expr: sum(sales.amount)
    - name: 订单数
      expr: count(distinct sales.id)
    - name: 复合指标
      expr: sum(sales.amount) / count(*)
    - name: 幽灵
      expr: sum(ghost.amount)
  ontology:
    terms: []
`;

describe('Apache Ossie YAML import (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let accessKey = '';
  let secret = '';
  let apiKeyId = 0;
  let memberKeyId = 0;
  let memberAccessKey = '';
  let memberSecret = '';
  let memberAccount = '';
  let dsId = 0;
  const stamp = Date.now();
  const dbPath = `/tmp/test-ossie-e2e-${stamp}.db`;

  const ossieDoc = () => parseYaml(OSSIE_YAML) as unknown;

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    adminToken = await login(app);

    const db = new Database(dbPath);
    db.exec(
      `CREATE TABLE sales (
        id INTEGER PRIMARY KEY,
        order_no TEXT,
        region TEXT,
        amount REAL
      )`,
    );
    const insert = db.prepare(
      'INSERT INTO sales (id, order_no, region, amount) VALUES (?, ?, ?, ?)',
    );
    for (let i = 0; i < 6; i++) {
      insert.run(i + 1, `SO-${i}`, i % 2 ? 'east' : 'west', i * 2.5);
    }
    db.close();

    const created = await request(app.getHttpServer())
      .post('/api/v1/datasource/add')
      .set(TOKEN_HEADER, adminToken)
      .send({
        name: `e2e-ossie-ds-${stamp}`,
        description: 'ossie import e2e',
        type: 'sqlite',
        configuration: encryptFrontendConfig({ db: dbPath }),
      });
    expect(created.status).toBe(200);
    dsId = (created.body as ApiEnvelope<{ id: number }>).data.id;
    const chosen = await request(app.getHttpServer())
      .post(`/api/v1/datasource/chooseTables/${dsId}`)
      .set(TOKEN_HEADER, adminToken)
      .send([{ table_name: 'sales', table_comment: '销售订单' }]);
    expect(chosen.status).toBe(200);

    // admin API key + member (no layer authority) with an API key
    const key = async (token: string) => {
      const c = await request(app.getHttpServer())
        .post('/api/v1/system/apikey')
        .set(TOKEN_HEADER, token)
        .send({});
      expect(c.status).toBe(200);
      const id = (c.body as ApiEnvelope<{ id: number }>).data.id;
      const list = await request(app.getHttpServer())
        .get('/api/v1/system/apikey')
        .set(TOKEN_HEADER, token);
      const row = (
        list.body as ApiEnvelope<Array<{ id: number; access_key: string }>>
      ).data.find((k) => k.id === id)!;
      const revealed = await request(app.getHttpServer())
        .get(`/api/v1/system/apikey/${id}/secret`)
        .set(TOKEN_HEADER, token);
      const s = (revealed.body as ApiEnvelope<{ secret_key: string }>).data
        .secret_key;
      return { id, accessKey: row.access_key, secret: s };
    };
    ({ id: apiKeyId, accessKey, secret } = await key(adminToken));
    memberAccount = `e2e-ossie-member-${stamp}`;
    await request(app.getHttpServer())
      .post('/api/v1/user')
      .set(TOKEN_HEADER, adminToken)
      .send({
        account: memberAccount,
        password: 'Init1234!',
        email: `${memberAccount}@e2e.test`,
        name: 'Ossie Member',
        oid: SEED.defaultWorkspace.id,
        oid_list: [SEED.defaultWorkspace.id],
        status: 1,
      });
    const memberToken = await login(app, memberAccount, 'Init1234!');
    ({
      id: memberKeyId,
      accessKey: memberAccessKey,
      secret: memberSecret,
    } = await key(memberToken));
  });

  afterAll(async () => {
    await prisma.tableSemantic
      .deleteMany({ where: { datasourceId: dsId } })
      .catch(() => undefined);
    await prisma.fieldSemantic
      .deleteMany({ where: { datasourceId: dsId } })
      .catch(() => undefined);
    await prisma.metricDef
      .deleteMany({
        where: {
          oid: SEED.defaultWorkspace.id,
          name: { in: ['订单总额', '订单数', '复合指标', '幽灵'] },
        },
      })
      .catch(() => undefined);
    await prisma.apiKey
      .deleteMany({ where: { id: { in: [apiKeyId, memberKeyId] } } })
      .catch(() => undefined);
    await prisma.datasource
      .delete({ where: { id: dsId } })
      .catch(() => undefined);
    await prisma.user
      .deleteMany({ where: { account: memberAccount } })
      .catch(() => undefined);
    await app.close();
  });

  it('format=ossie on /meta/semantic/import: tables + described columns, ghost table reported', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/meta/semantic/import')
      .set('X-QUERYPRISM-APIKEY', accessKey)
      .set('X-QUERYPRISM-APISECRET', secret)
      .send({ format: 'ossie', datasource_id: dsId, document: ossieDoc() });
    expect(res.status).toBe(200);
    const out = (res.body as ApiEnvelope<Summary>).data;
    expect(out.applied).toBe(2);
    expect(out.by_scope).toMatchObject({ WORKSPACE: 2 });
    expect(out.failed.map((f) => f.row)).toEqual(['table:ghost']);
    // the admin UI lists the imported table with its aliases
    const page = await request(app.getHttpServer())
      .get(`/api/v1/system/semantic/page/table/1/50?datasource_id=${dsId}`)
      .set(TOKEN_HEADER, adminToken);
    const rows = (
      page.body as ApiEnvelope<{
        data: Array<{ table_name: string; meaning: string; aliases: string[] }>;
      }>
    ).data.data;
    const sales = rows.find((r) => r.table_name === 'sales');
    expect(sales).toMatchObject({ meaning: '销售订单', aliases: ['订单表'] });
    expect(rows.some((r) => r.table_name === 'ghost')).toBe(false);
  });

  it('an auto-detected document on /meta/metric/import: atomic measures applied, the rest reported', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/meta/metric/import')
      .set('X-QUERYPRISM-APIKEY', accessKey)
      .set('X-QUERYPRISM-APISECRET', secret)
      .send({ datasource_id: dsId, ...(ossieDoc() as object) });
    expect(res.status).toBe(200);
    const out = (res.body as ApiEnvelope<Summary>).data;
    expect(out.applied).toBe(2);
    expect(out.failed.map((f) => f.row).sort()).toEqual([
      'measure:复合指标',
      'metric:幽灵',
    ]);
    const metrics = await prisma.metricDef.findMany({
      where: {
        oid: SEED.defaultWorkspace.id,
        kind: 'atomic',
        name: { in: ['订单总额', '订单数'] },
      },
    });
    expect(metrics).toHaveLength(2);
    const total = metrics.find((m) => m.name === '订单总额')!;
    expect(total.definition).toMatchObject({
      datasource_id: dsId,
      table_name: 'sales',
      field_name: 'amount',
      aggregation: 'SUM',
    });
    expect(total.code).toMatch(/^msr_[0-9a-z]+$/);
    expect(metrics.find((m) => m.name === '订单数')!.definition).toMatchObject({
      aggregation: 'COUNT_DISTINCT',
      field_name: 'id',
    });
  });

  it("a member's key fails every WORKSPACE row (no layer authority), nothing written", async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/meta/semantic/import')
      .set('X-QUERYPRISM-APIKEY', memberAccessKey)
      .set('X-QUERYPRISM-APISECRET', memberSecret)
      .send({ format: 'ossie', datasource_id: dsId, document: ossieDoc() });
    expect(res.status).toBe(200);
    const out = (res.body as ApiEnvelope<Summary>).data;
    expect(out.applied).toBe(0);
    expect(out.failed.length).toBeGreaterThanOrEqual(2);
    expect(out.failed.every((f) => f.reason.length > 0)).toBe(true);
  });

  it('the UI route imports YAML text; broken YAML / non-Ossie / missing datasource are 400', async () => {
    const ok = await request(app.getHttpServer())
      .post('/api/v1/system/semantic/import_ossie')
      .set(TOKEN_HEADER, adminToken)
      .send({ datasource_id: dsId, yaml: OSSIE_YAML });
    expect(ok.status).toBe(200);
    expect((ok.body as ApiEnvelope<Summary>).data.applied).toBe(4);
    const badYaml = await request(app.getHttpServer())
      .post('/api/v1/system/semantic/import_ossie')
      .set(TOKEN_HEADER, adminToken)
      .send({ datasource_id: dsId, yaml: 'a: [unclosed' });
    expect(badYaml.status).toBe(400);
    const notOssie = await request(app.getHttpServer())
      .post('/api/v1/system/semantic/import_ossie')
      .set(TOKEN_HEADER, adminToken)
      .send({ datasource_id: dsId, yaml: 'foo: bar' });
    expect(notOssie.status).toBe(400);
    const noDs = await request(app.getHttpServer())
      .post('/api/v1/system/semantic/import_ossie')
      .set(TOKEN_HEADER, adminToken)
      .send({ yaml: OSSIE_YAML });
    expect(noDs.status).toBe(400);
    const anonymous = await request(app.getHttpServer())
      .post('/api/v1/system/semantic/import_ossie')
      .send({ datasource_id: dsId, yaml: OSSIE_YAML });
    expect(anonymous.status).toBe(401);
  });

  it('an Ossie request without a usable datasource_id is 400', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/meta/semantic/import')
      .set('X-QUERYPRISM-APIKEY', accessKey)
      .set('X-QUERYPRISM-APISECRET', secret)
      .send({ format: 'ossie', document: ossieDoc() });
    expect(res.status).toBe(400);
  });
});
