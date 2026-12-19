// Metric + data-standard ingestion e2e — MetaDataImprove M4 channels: the
// ApiKeyGuard-authenticated POST /meta/metric/import and /meta/standard/import
// (JSON batches) and the admin Excel export/import round-trip over the six
// sheets. Real services + real Prisma (semantic-meta.e2e-spec pattern).
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import ExcelJS from 'exceljs';
import { PrismaService } from './../src/database/prisma.service';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  type ApiEnvelope,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';

describe('Metric + standard ingestion (e2e)', () => {
  let app: INestApplication<App>;
  let token: string;
  let prisma: PrismaService;
  let apiKeyId: number | null = null;
  let accessKey = '';
  let secret = '';
  // Codes this suite imports (JSON batches + the Excel workbook): the sweeps
  // remove only those rows, so other specs' metrics/standards survive.
  const OWN_METRICS = {
    where: {
      code: { in: ['api_pay_amount', 'api_personal_metric', 'excel_7d'] },
    },
  };
  const OWN_STANDARDS = {
    where: { code: { in: ['api_gmv', 'api_personal_std', 'excel_jian'] } },
  };

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    token = await login(app);
    await prisma.metricDef.deleteMany(OWN_METRICS);
    await prisma.dataStandard.deleteMany(OWN_STANDARDS);

    // Provision one API key for the admin (uid 1) — created + revealed via
    // the existing apikey admin surface.
    const created = await request(app.getHttpServer())
      .post('/api/v1/system/apikey')
      .set(TOKEN_HEADER, token)
      .send({});
    expect(created.status).toBe(200);
    apiKeyId = (created.body as ApiEnvelope<{ id: number }>).data.id;
    const list = await request(app.getHttpServer())
      .get('/api/v1/system/apikey')
      .set(TOKEN_HEADER, token);
    const keyRow = (
      list.body as ApiEnvelope<Array<{ id: number; access_key: string }>>
    ).data.find((k) => k.id === apiKeyId);
    accessKey = keyRow!.access_key;
    const revealed = await request(app.getHttpServer())
      .get(`/api/v1/system/apikey/${apiKeyId}/secret`)
      .set(TOKEN_HEADER, token);
    secret = (revealed.body as ApiEnvelope<{ secret_key: string }>).data
      .secret_key;
  });

  afterAll(async () => {
    await prisma.metricDef.deleteMany(OWN_METRICS).catch(() => undefined);
    await prisma.dataStandard.deleteMany(OWN_STANDARDS).catch(() => undefined);
    if (apiKeyId != null) {
      await prisma.apiKey
        .delete({ where: { id: apiKeyId } })
        .catch(() => undefined);
    }
    await app.close();
  });

  it('rejects the meta imports without API key headers (401)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/meta/metric/import')
      .send([{ kind: 'period', code: 'x', name: 'x' }]);
    expect(res.status).toBe(401);
    const res2 = await request(app.getHttpServer())
      .post('/api/v1/meta/standard/import')
      .send([{ kind: 'unit', code: 'x', term: 'x', name: 'x' }]);
    expect(res2.status).toBe(401);
  });

  it('imports metric + standard JSON batches at WORKSPACE via API key auth', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/meta/metric/import')
      .set('X-QUERYPRISM-APIKEY', accessKey)
      .set('X-QUERYPRISM-APISECRET', secret)
      .send([
        {
          kind: 'atomic',
          code: 'api_pay_amount',
          name: '支付金额',
          unit: '元',
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
          aggregation: 'SUM',
        },
        // A bad row is reported, not fatal (missing aggregation).
        {
          kind: 'atomic',
          code: 'api_broken',
          name: '坏行',
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
        },
      ]);
    expect(res.status).toBe(200);
    const out = (
      res.body as ApiEnvelope<{ applied: number; failed: unknown[] }>
    ).data;
    expect(out.applied).toBe(1);
    expect(out.failed).toHaveLength(1);

    const row = await prisma.metricDef.findFirst({
      where: { scope: 'WORKSPACE', kind: 'atomic', code: 'api_pay_amount' },
    });
    expect(row?.name).toBe('支付金额');

    const std = await request(app.getHttpServer())
      .post('/api/v1/meta/standard/import')
      .set('X-QUERYPRISM-APIKEY', accessKey)
      .set('X-QUERYPRISM-APISECRET', secret)
      .send([
        {
          kind: 'naming',
          code: 'api_gmv',
          term: 'GMV',
          name: '商品交易总额',
          category: 'business_noun',
        },
      ]);
    expect(std.status).toBe(200);
    expect((std.body as ApiEnvelope<{ applied: number }>).data.applied).toBe(1);
    const stdRow = await prisma.dataStandard.findFirst({
      where: { scope: 'WORKSPACE', code: 'api_gmv' },
    });
    expect(stdRow?.name).toBe('商品交易总额');
  });

  it('imports PERSONAL rows and rejects invalid scopes per row', async () => {
    const metricRes = await request(app.getHttpServer())
      .post('/api/v1/meta/metric/import')
      .set('X-QUERYPRISM-APIKEY', accessKey)
      .set('X-QUERYPRISM-APISECRET', secret)
      .send([
        {
          kind: 'atomic',
          code: 'api_personal_metric',
          name: '个人指标',
          unit: '元',
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
          aggregation: 'SUM',
          scope: 'PERSONAL',
          enabled: false,
        },
        {
          kind: 'atomic',
          code: 'api_bad_scope_metric',
          name: '坏层级',
          datasource_id: SEED.defaultDatasource.id,
          table_name: 'sales_order',
          field_name: 'amount',
          aggregation: 'SUM',
          scope: 'team',
        },
      ]);
    expect(metricRes.status).toBe(200);
    const metricOut = (
      metricRes.body as ApiEnvelope<{
        applied: number;
        by_scope: Record<string, number>;
        failed: unknown[];
      }>
    ).data;
    expect(metricOut.applied).toBe(1);
    expect(metricOut.by_scope).toEqual({
      GLOBAL: 0,
      WORKSPACE: 0,
      PERSONAL: 1,
    });
    expect(metricOut.failed).toHaveLength(1);
    const personalMetric = await prisma.metricDef.findFirst({
      where: { scope: 'PERSONAL', code: 'api_personal_metric' },
    });
    expect(personalMetric?.ownerUid).toBe(1);
    expect(personalMetric?.enabled).toBe(false);

    const stdRes = await request(app.getHttpServer())
      .post('/api/v1/meta/standard/import')
      .set('X-QUERYPRISM-APIKEY', accessKey)
      .set('X-QUERYPRISM-APISECRET', secret)
      .send([
        {
          kind: 'naming',
          code: 'api_personal_std',
          term: '个人词',
          name: '个人标准词',
          category: 'business_noun',
          scope: 'PERSONAL',
          enabled: false,
        },
      ]);
    expect(stdRes.status).toBe(200);
    const stdOut = (
      stdRes.body as ApiEnvelope<{
        applied: number;
        by_scope: Record<string, number>;
      }>
    ).data;
    expect(stdOut.applied).toBe(1);
    expect(stdOut.by_scope.PERSONAL).toBe(1);
    const personalStd = await prisma.dataStandard.findFirst({
      where: { scope: 'PERSONAL', code: 'api_personal_std' },
    });
    expect(personalStd?.ownerUid).toBe(1);
    expect(personalStd?.enabled).toBe(false);
  });

  it('Excel export → import round-trips rows across sheets', async () => {
    // Build a tiny import workbook (one metric sheet + the standards sheet).
    const wb = new ExcelJS.Workbook();
    const period = wb.addWorksheet('time_periods');
    period.addRow([
      'code',
      'name',
      'aliases',
      'mode',
      'time_unit',
      'count',
      'anchor',
      'description',
      'enabled',
      'scope',
    ]);
    period.addRow([
      'excel_7d',
      '近7天',
      '最近一周',
      'recent',
      'day',
      7,
      '',
      '',
      'false',
      'PERSONAL',
    ]);
    const units = wb.addWorksheet('data_standards');
    units.addRow([
      'kind',
      'code',
      'term',
      'name',
      'aliases',
      'category',
      'description',
      'enabled',
      'scope',
    ]);
    units.addRow([
      'unit',
      'excel_jian',
      '件',
      '件',
      '',
      'count',
      '',
      'false',
      'PERSONAL',
    ]);
    const buf = await wb.xlsx.writeBuffer();

    const uploaded = await request(app.getHttpServer())
      .post('/api/v1/system/metric/uploadExcel')
      .set(TOKEN_HEADER, token)
      .attach('file', Buffer.from(buf), 'metrics.xlsx');
    expect(uploaded.status).toBe(200);
    const out = (uploaded.body as ApiEnvelope<{ applied: number }>).data;
    expect(out.applied).toBeGreaterThanOrEqual(2);

    const periodRow = await prisma.metricDef.findFirst({
      where: { scope: 'PERSONAL', kind: 'period', code: 'excel_7d' },
    });
    expect(periodRow?.name).toBe('近7天');
    expect(periodRow?.enabled).toBe(false);
    const unitRow = await prisma.dataStandard.findFirst({
      where: { scope: 'PERSONAL', code: 'excel_jian' },
    });
    expect(unitRow?.term).toBe('件');
    expect(unitRow?.enabled).toBe(false);

    // Export AFTER the import above: the workbook must re-import cleanly
    // (round-trip shape) and now always holds this case's own rows, so the
    // case does not depend on the sibling cases having run first.
    const exported = await request(app.getHttpServer())
      .get('/api/v1/system/metric/export')
      .set(TOKEN_HEADER, token)
      .responseType('blob');
    expect(exported.status).toBe(200);
    expect(exported.headers['content-type']).toContain('spreadsheetml');
    const exportedWb = new ExcelJS.Workbook();
    const exportedBytes: unknown = exported.body;
    await exportedWb.xlsx.load(exportedBytes as ExcelJS.Buffer);
    expect(exportedWb.getWorksheet('time_periods')!.getRow(1).values).toContain(
      'scope',
    );
    expect(
      exportedWb.getWorksheet('data_standards')!.getRow(1).values,
    ).toContain('scope');

    const reupload = await request(app.getHttpServer())
      .post('/api/v1/system/metric/uploadExcel')
      .set(TOKEN_HEADER, token)
      .attach(
        'file',
        Buffer.from(exported.body as ArrayBuffer),
        'metrics-roundtrip.xlsx',
      );
    expect(reupload.status).toBe(200);
    // A 200 alone hides per-row rejections (the importer reports them in the
    // body and still returns 200).
    const roundtrip = (
      reupload.body as ApiEnvelope<{
        applied: number;
        failed: Array<{ row: string }>;
      }>
    ).data;
    expect(roundtrip.failed).toEqual([]);
    expect(roundtrip.applied).toBeGreaterThanOrEqual(2);
  });
});
