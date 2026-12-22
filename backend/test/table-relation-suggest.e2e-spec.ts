// Relation suggestion e2e (semantic-layer dev plan M1): the suggest route's
// authority, tenant isolation and response contract. The planner and the
// probe rules are pinned by table-relation-suggest.spec.ts; here the connector
// is scripted so the contract is asserted without depending on the demo
// database's table shapes. DatasourceService stays real — the 404 for another
// workspace's datasource is the production oid scope, not a stub.
//
// Convention (test-decoupling tier 3): the app (with the connector override)
// boots once; per-test resources are built in beforeEach and removed in
// afterEach. Error bodies are plain text (res.text), never the envelope.
import { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/database/prisma.service';
import { DbConnectorFactory } from './../src/datasource/db-connector/db-connector.factory';
import {
  API_PREFIX,
  TOKEN_HEADER,
  login,
  type ApiEnvelope,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';
import { createTestUser, type TestUser } from './helpers/factories';

interface RelationSuggestion {
  from_table: string;
  from_field: string;
  to_table: string;
  to_field: string;
  confidence: 'high' | 'medium';
  containment: number;
  containment_source: 'probe' | 'sample';
  self_reference: boolean;
  default: boolean;
  reason_key: string;
  reason: string;
  competing?: unknown[];
}

interface RelationSuggestResult {
  datasource_id: number;
  suggestions: RelationSuggestion[];
  probed: number;
  truncated: boolean;
}

const PROBE_KEY = 'relation.suggest_max_probes';
/** semantic.proposal_sample_rows default — a sample of exactly this many
 *  rows counts as truncated (rows.length < limit is the "complete" test). */
const SAMPLE_ROWS = 200;

describe('Table relation suggestions (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let member: TestUser;
  let foreignDsId = 0;
  let foreignWsId = 0;
  let dsId = 0;

  /** Scripted connector every request of this spec runs against. */
  const connector = {
    getTableSampleData: jest.fn(),
    getFields: jest.fn(),
    execSql: jest.fn(),
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DbConnectorFactory)
      .useValue({
        withConnector: <T>(
          _ds: unknown,
          fn: (c: typeof connector) => Promise<T>,
        ) => fn(connector),
      })
      .compile();
    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix(API_PREFIX);
    await app.init();
    prisma = app.get(PrismaService);
    adminToken = await login(app);
    member = await createTestUser(app, adminToken, { name: 'Suggest Member' });
    const foreignWs = await prisma.workspace.create({
      data: { name: `e2e-suggest-ws-${Date.now()}` },
    });
    foreignWsId = foreignWs.id;
    foreignDsId = (
      await prisma.datasource.create({
        data: { oid: foreignWsId, name: 'e2e-suggest-foreign', type: 'sqlite' },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.datasource
      .delete({ where: { id: foreignDsId } })
      .catch(() => undefined);
    await prisma.workspace
      .delete({ where: { id: foreignWsId } })
      .catch(() => undefined);
    // `member?.` — when beforeAll failed before the user was created this
    // hook must still reach app.close(), or Jest hangs on open handles.
    await prisma.user
      .deleteMany({ where: { account: member?.account ?? '' } })
      .catch(() => undefined);
    await app.close();
  });

  /** customers(id PK, name), orders(id PK, customer_id, region_id),
   *  regions(id PK) — the shape every case below scripts samples for. */
  beforeEach(async () => {
    const ds = await prisma.datasource.create({
      data: {
        oid: SEED.defaultWorkspace.id,
        name: `e2e-suggest-${Date.now()}-${Math.random()}`,
        type: 'sqlite',
      },
    });
    dsId = ds.id;
    const mk = (tableName: string) =>
      prisma.table.create({ data: { datasourceId: dsId, tableName } });
    const customers = await mk('customers');
    const orders = await mk('orders');
    const regions = await mk('regions');
    const field = (
      tableId: number,
      fieldName: string,
      fieldType: string,
      isPrimaryKey: boolean,
      fieldIndex: number,
    ) =>
      prisma.field.create({
        data: { tableId, fieldName, fieldType, isPrimaryKey, fieldIndex },
      });
    await field(customers.id, 'id', 'INTEGER', true, 1);
    await field(customers.id, 'name', 'TEXT', false, 2);
    await field(orders.id, 'id', 'INTEGER', true, 1);
    await field(orders.id, 'customer_id', 'INTEGER', false, 2);
    await field(orders.id, 'region_id', 'INTEGER', false, 3);
    await field(regions.id, 'id', 'INTEGER', true, 1);
    connector.getTableSampleData.mockReset();
    connector.getFields.mockReset();
    connector.execSql.mockReset();
  });

  afterEach(async () => {
    await prisma.systemVariable
      .deleteMany({ where: { name: PROBE_KEY } })
      .catch(() => undefined);
    await prisma.datasource
      .delete({ where: { id: dsId } })
      .catch(() => undefined);
  });

  const suggest = (token: string, id: number) =>
    request(app.getHttpServer())
      .post(`/api/v1/table_relation/suggest/${id}`)
      .set(TOKEN_HEADER, token)
      .send({});

  /** orders' three columns are sample-aligned [id, customer_id, region_id];
   *  `keysTruncated` gives the key tables a full-size sample so a poor
   *  containment cannot drop the pair and it goes to the probe. */
  function wire(customerIds: number[], keysTruncated = false) {
    const keyRows = (width: number) =>
      keysTruncated
        ? Array.from({ length: SAMPLE_ROWS }, (_, i) =>
            Array.from({ length: width }, (_v, k) => (k === 0 ? i + 1 : 'x')),
          )
        : [1, 2, 3, 4, 5].map((v) =>
            Array.from({ length: width }, (_v, k) => (k === 0 ? v : 'x')),
          );
    connector.getTableSampleData.mockImplementation((name: string) => {
      if (name === 'customers') return Promise.resolve(keyRows(2));
      if (name === 'regions') return Promise.resolve(keyRows(1));
      return Promise.resolve(customerIds.map((v, i) => [i + 1, v, v]));
    });
  }

  it('returns the contract for sample-settled pairs, with no probe', async () => {
    wire([1, 2, 3, 4, 5]);
    const res = await suggest(adminToken, dsId);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<RelationSuggestResult>).data;
    expect(data).toMatchObject({
      datasource_id: dsId,
      probed: 0,
      truncated: false,
    });
    // Both FK columns name their key table (plural stem: customer/customers,
    // region/regions), so the short-value guard excludes neither; the samples
    // settle both at containment 1 and no probe runs. Five consecutive integer
    // keys are DENSE, hence confidence `medium` by design. (A short-value
    // column with no name affinity is dropped — pinned by the unit spec,
    // not reproducible here without breaking the probe case below, which
    // needs region_id → regions as its second candidate.)
    const settled = (from_field: string, to_table: string) => ({
      from_table: 'orders',
      from_field,
      to_table,
      to_field: 'id',
      confidence: 'medium',
      containment: 1,
      containment_source: 'sample',
      self_reference: false,
      default: true,
      reason_key: 'name_and_values',
      reason: expect.any(String),
    });
    expect(data.suggestions).toHaveLength(2);
    expect(data.suggestions).toEqual(
      expect.arrayContaining([
        settled('customer_id', 'customers'),
        settled('region_id', 'regions'),
      ]),
    );
    expect(connector.execSql).not.toHaveBeenCalled();
  });

  it('probes an undecided pair and reports truncated when the budget is spent', async () => {
    await prisma.systemVariable.upsert({
      where: { name: PROBE_KEY },
      create: {
        name: PROBE_KEY,
        varType: 'str',
        type: 'parameter',
        value: '1',
      },
      update: { value: '1' },
    });
    // customer_id → customers and region_id → regions both need a probe;
    // the budget allows one.
    wire([1, 100, 200, 300, 400], true);
    connector.execSql.mockResolvedValue({
      columns: ['total', 'matched'],
      rows: [['10', '10']],
    });
    const res = await suggest(adminToken, dsId);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<RelationSuggestResult>).data;
    expect(data).toMatchObject({ probed: 1, truncated: true });
    expect(data.suggestions).toHaveLength(1);
    expect(data.suggestions[0]).toMatchObject({
      from_field: 'customer_id',
      containment_source: 'probe',
      containment: 1,
    });
    expect(connector.execSql).toHaveBeenCalledTimes(1);
    // Two key tables + orders were sampled, each once.
    expect(connector.getTableSampleData).toHaveBeenCalledTimes(3);
  });

  it('rejects a non-admin member (403) before touching the datasource', async () => {
    wire([1, 2, 3, 4, 5]);
    const res = await suggest(member.token, dsId);
    expect(res.status).toBe(403);
    expect(res.text.length).toBeGreaterThan(0);
    expect(connector.getTableSampleData).not.toHaveBeenCalled();
  });

  it("404s another workspace's datasource", async () => {
    const res = await suggest(adminToken, foreignDsId);
    expect(res.status).toBe(404);
    expect(res.text.length).toBeGreaterThan(0);
    expect(connector.getTableSampleData).not.toHaveBeenCalled();
  });

  it('requires a token (401)', async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/table_relation/suggest/${dsId}`)
      .send({});
    expect(res.status).toBe(401);
  });

  it('rejects a non-numeric datasource id (400)', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/table_relation/suggest/abc')
      .set(TOKEN_HEADER, adminToken)
      .send({});
    expect(res.status).toBe(400);
  });
});
