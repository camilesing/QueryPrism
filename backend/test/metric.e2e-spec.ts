// Metric system + data standards admin e2e — MetaDataImprove M4 layer
// surface over real HTTP: direct writes by layer authority, member proposals
// → admin approval loop (shared metric/standard inbox), version history,
// composite-expression validation, and the page visibility filter.
// Real services + real Prisma (CRUD-block pattern from semantic.e2e-spec).
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from './../src/database/prisma.service';
import {
  type ApiEnvelope,
  TOKEN_HEADER,
  bootstrapApp,
  login,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';
import { createTestUser } from './helpers/factories';

describe('Metric system + data standards admin (e2e)', () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let memberToken: string;
  let prisma: PrismaService;
  let memberAccount: string;
  let memberUid = 0;

  // Every row this suite writes carries one of these codes, and its only
  // change requests are the member's proposals — so the sweeps remove exactly
  // those rows and leave other specs' metrics/standards/requests alone.
  const METRIC_CODES = [
    'pay_amount',
    'last_7d',
    'my_pay',
    'admin_private_metric',
    'ws_page_metric',
  ];
  const STANDARD_CODES = ['annual_revenue'];

  const wipeOwnRows = async (): Promise<void> => {
    await prisma.metricDef
      .deleteMany({ where: { code: { in: METRIC_CODES } } })
      .catch(() => undefined);
    await prisma.dataStandard
      .deleteMany({ where: { code: { in: STANDARD_CODES } } })
      .catch(() => undefined);
    await prisma.semanticChangeRequest
      .deleteMany({ where: { proposerUid: memberUid } })
      .catch(() => undefined);
  };

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    adminToken = await login(app);

    // A normal member of workspace 1 (weight 0).
    const member = await createTestUser(app, adminToken, {
      name: 'Metric Member',
    });
    memberAccount = member.account;
    memberToken = member.token;
    memberUid = member.uid;

    await wipeOwnRows();
  });

  afterAll(async () => {
    await wipeOwnRows();
    if (memberAccount) {
      await prisma.user
        .deleteMany({ where: { account: memberAccount } })
        .catch(() => undefined);
    }
    await app.close();
  });

  it('ws admin upserts atomic/derived metrics directly + version history lands', async () => {
    const atomic = await request(app.getHttpServer())
      .put('/api/v1/system/metric')
      .set(TOKEN_HEADER, adminToken)
      .send({
        kind: 'atomic',
        scope: 'WORKSPACE',
        code: 'pay_amount',
        name: '支付金额',
        unit: '元',
        definition: {
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
          aggregation: 'SUM',
        },
      });
    expect(atomic.status).toBe(200);
    const atomicOut = (
      atomic.body as ApiEnvelope<{ applied: boolean; id: number }>
    ).data;
    expect(atomicOut.applied).toBe(true);

    // definition keys are snake on the wire — wait, the definition is the
    // stored Json verbatim; the DTO accepts it as-is. Re-save to bump version.
    const again = await request(app.getHttpServer())
      .put('/api/v1/system/metric')
      .set(TOKEN_HEADER, adminToken)
      .send({
        kind: 'atomic',
        scope: 'WORKSPACE',
        code: 'pay_amount',
        name: '支付金额（修订）',
        unit: '元',
        definition: {
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
          aggregation: 'SUM',
        },
      });
    expect(again.status).toBe(200);

    const versions = await request(app.getHttpServer())
      .get(`/api/v1/system/metric/versions/${atomicOut.id}`)
      .set(TOKEN_HEADER, adminToken);
    expect(versions.status).toBe(200);
    expect(
      (versions.body as ApiEnvelope<Array<{ version: number }>>).data,
    ).toHaveLength(2);
  });

  it('rejects malformed definitions and composite self-reference', async () => {
    const badExpr = await request(app.getHttpServer())
      .put('/api/v1/system/metric')
      .set(TOKEN_HEADER, adminToken)
      .send({
        kind: 'composite',
        scope: 'WORKSPACE',
        code: 'atv',
        name: '客单价',
        definition: { expression: 'atv / pay_amount' },
      });
    expect(badExpr.status).toBe(400);

    const badDef = await request(app.getHttpServer())
      .put('/api/v1/system/metric')
      .set(TOKEN_HEADER, adminToken)
      .send({
        kind: 'modifier',
        scope: 'WORKSPACE',
        code: 'baby',
        name: '母婴类',
        definition: {
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'category',
          operator: 'between',
          values: ['a'],
        },
      });
    expect(badDef.status).toBe(400);
  });

  it('member proposal → ws admin approval applies at the WORKSPACE layer (metric)', async () => {
    const propose = await request(app.getHttpServer())
      .put('/api/v1/system/metric')
      .set(TOKEN_HEADER, memberToken)
      .send({
        kind: 'period',
        scope: 'WORKSPACE',
        code: 'last_7d',
        name: '最近7天',
        definition: { mode: 'recent', time_unit: 'day', count: 7 },
        note: '补充时间周期',
      });
    expect(propose.status).toBe(200);
    const proposed = (
      propose.body as ApiEnvelope<{ applied: boolean; request_id: number }>
    ).data;
    expect(proposed.applied).toBe(false);

    const before = await prisma.metricDef.findFirst({
      where: { scope: 'WORKSPACE', kind: 'period', code: 'last_7d' },
    });
    expect(before).toBeNull();

    // The shared M4 inbox (metric + standard) lists it.
    const inbox = await request(app.getHttpServer())
      .get('/api/v1/system/metric/requests/pending/1/10')
      .set(TOKEN_HEADER, adminToken);
    expect(inbox.status).toBe(200);
    const items = (
      inbox.body as ApiEnvelope<{
        data: Array<{ id: number; entity_type: string }>;
      }>
    ).data.data;
    const found = items.find((i) => i.id === proposed.request_id);
    expect(found).toBeDefined();
    expect(found?.entity_type).toBe('metric');

    const review = await request(app.getHttpServer())
      .put('/api/v1/system/metric/request/review')
      .set(TOKEN_HEADER, adminToken)
      .send({ id: proposed.request_id, approve: true });
    expect(review.status).toBe(200);

    const applied = await prisma.metricDef.findFirst({
      where: { scope: 'WORKSPACE', kind: 'period', code: 'last_7d' },
    });
    expect(applied).not.toBeNull();

    // A member may not review: create a FRESH pending WORKSPACE proposal (the
    // approved one above would fail the status check first and prove nothing).
    const pending = await request(app.getHttpServer())
      .put('/api/v1/system/metric')
      .set(TOKEN_HEADER, memberToken)
      .send({
        kind: 'period',
        scope: 'WORKSPACE',
        code: 'last_30d',
        name: '最近30天',
        definition: { mode: 'recent', time_unit: 'day', count: 30 },
      });
    const pendingId = (pending.body as ApiEnvelope<{ request_id: number }>).data
      .request_id;
    const denied = await request(app.getHttpServer())
      .put('/api/v1/system/metric/request/review')
      .set(TOKEN_HEADER, memberToken)
      .send({ id: pendingId, approve: true });
    expect(denied.status).toBe(403);
  });

  it('member writes PERSONAL metrics directly; page shows visible layers only', async () => {
    const res = await request(app.getHttpServer())
      .put('/api/v1/system/metric')
      .set(TOKEN_HEADER, memberToken)
      .send({
        kind: 'atomic',
        scope: 'PERSONAL',
        code: 'my_pay',
        name: '我的支付金额',
        definition: {
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
          aggregation: 'MAX',
        },
      });
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ applied: boolean }>).data.applied).toBe(
      true,
    );

    // A different user's PERSONAL metric must be invisible to the member.
    await prisma.metricDef.create({
      data: {
        kind: 'atomic',
        scope: 'PERSONAL',
        oid: SEED.defaultWorkspace.id,
        ownerUid: 1,
        code: 'admin_private_metric',
        name: '管理员私有指标',
        definition: {
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
          aggregation: 'MIN',
        },
        enabled: true,
      },
    });

    // A WORKSPACE row the page must show — created HERE (not inherited from
    // an earlier case) so the visibility check passes on its own.
    await prisma.metricDef.create({
      data: {
        kind: 'atomic',
        scope: 'WORKSPACE',
        oid: SEED.defaultWorkspace.id,
        code: 'ws_page_metric',
        name: '工作空间支付金额',
        definition: {
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
          aggregation: 'SUM',
        },
        enabled: true,
      },
    });

    const memberPage = await request(app.getHttpServer())
      .get('/api/v1/system/metric/page/atomic/1/50')
      .set(TOKEN_HEADER, memberToken);
    expect(memberPage.status).toBe(200);
    const rows = (
      memberPage.body as ApiEnvelope<{
        data: Array<{ scope: string; owner_uid: number | null; code: string }>;
      }>
    ).data.data;
    expect(rows.some((r) => r.code === 'admin_private_metric')).toBe(false);
    for (const row of rows) {
      if (row.scope === 'PERSONAL') {
        expect(row.owner_uid).toBe(memberUid);
      }
    }
    expect(rows.some((r) => r.scope === 'WORKSPACE')).toBe(true);
    expect(rows.some((r) => r.scope === 'PERSONAL')).toBe(true);
  });

  it('data standards: upsert + shared inbox + naming entry visible on page', async () => {
    const propose = await request(app.getHttpServer())
      .put('/api/v1/system/standard')
      .set(TOKEN_HEADER, memberToken)
      .send({
        kind: 'naming',
        scope: 'WORKSPACE',
        code: 'annual_revenue',
        term: '年营收',
        name: '年度总营业额',
        category: 'business_noun',
      });
    expect(propose.status).toBe(200);
    const proposed = (
      propose.body as ApiEnvelope<{ applied: boolean; request_id: number }>
    ).data;
    expect(proposed.applied).toBe(false);

    const review = await request(app.getHttpServer())
      .put('/api/v1/system/metric/request/review')
      .set(TOKEN_HEADER, adminToken)
      .send({ id: proposed.request_id, approve: true });
    expect(review.status).toBe(200);

    const page = await request(app.getHttpServer())
      .get('/api/v1/system/standard/page/naming/1/50')
      .set(TOKEN_HEADER, adminToken);
    expect(page.status).toBe(200);
    const rows = (
      page.body as ApiEnvelope<{ data: Array<{ code: string; term: string }> }>
    ).data.data;
    expect(rows.some((r) => r.code === 'annual_revenue')).toBe(true);

    // Enable toggle round-trips a version.
    const row = await prisma.dataStandard.findFirst({
      where: { kind: 'naming', code: 'annual_revenue' },
    });
    expect(row).not.toBeNull();
    const toggle = await request(app.getHttpServer())
      .get(`/api/v1/system/standard/${row!.id}/enable/false`)
      .set(TOKEN_HEADER, adminToken);
    expect(toggle.status).toBe(200);
    const disabled = await prisma.dataStandard.findUnique({
      where: { id: row!.id },
    });
    expect(disabled?.enabled).toBe(false);
  });
});
