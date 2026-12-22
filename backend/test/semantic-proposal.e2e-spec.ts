// Semantic suggestions e2e — the real HTTP path over a live SQLite source:
// a workspace admin profiles one table (no LLM call), gets role / enum / metric
// suggestions with reasons and confidence, and bulk-accepts them through the
// existing governance path (direct WORKSPACE write, change request for GLOBAL).
// An all-NULL column (semantic-layer plan M3) is counted over the whole table
// and reported as kind 'empty', which the accept route refuses (400).
// The pure heuristics are covered by semantic-proposal.spec.ts; this suite
// proves auth, connector sampling, already-curated filtering and persistence.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import Database from 'better-sqlite3';
import { PrismaService } from './../src/database/prisma.service';
import { encryptFrontendConfig } from './../src/datasource/frontend-config-crypto';
import {
  type ApiEnvelope,
  TOKEN_HEADER,
  bootstrapApp,
  login,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';

interface Suggestion {
  kind: 'role' | 'enum' | 'metric' | 'empty';
  field: string;
  role?: string;
  confidence: number;
  reason: string;
  enum_values?: string[];
  metric?: { name: string; aggregation: string };
}

interface ProposalData {
  datasource_id: number;
  table_name: string;
  sampled_rows: number;
  suggestions: Suggestion[];
}

interface AcceptData {
  accepted: Array<{
    field_name: string;
    kind: string;
    applied: boolean;
    id?: number;
    request_id?: number;
  }>;
  failed: Array<{ field_name: string; kind: string; error: string }>;
}

describe('Semantic suggestions (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let wsAdminToken: string;
  let memberToken: string;
  let dsId = 0;
  let wsAdminUid = 0;

  const stamp = Date.now();
  const dbPath = `/tmp/test-proposal-e2e-${stamp}.db`;
  // No "admin" inside the account (the display NAME below still carries
  // "Admin"): GET /system/workspace/uws/option matches account / name /
  // email with one lookup, and workspace.e2e-spec.ts looks up "admin"
  // expecting THE admin account — the lookup tie-breaks by lowest id, so
  // the seeded admin (uid 1) wins over this later user.
  const wsAdminAccount = `e2e-proposal-owner-${stamp}`;
  const memberAccount = `e2e-proposal-member-${stamp}`;

  const propose = (token: string, table_name = 'sales') =>
    request(app.getHttpServer())
      .post('/api/v1/system/semantic/propose')
      .set(TOKEN_HEADER, token)
      .send({ datasource_id: dsId, table_name });

  const accept = (token: string, items: Array<Record<string, unknown>>) =>
    request(app.getHttpServer())
      .post('/api/v1/system/semantic/propose/accept')
      .set(TOKEN_HEADER, token)
      .send({ items });

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    adminToken = await login(app);

    // One table with every shape the profiler tells apart: a primary key, a
    // unique text code, a categorical dimension, an additive measure, a date
    // column, a boolean flag, a (nearly) empty free-text column and a column
    // that is NULL everywhere (never inserted → kind 'empty', plan M3).
    const db = new Database(dbPath);
    db.exec(
      `CREATE TABLE sales (
        id INTEGER PRIMARY KEY,
        order_no TEXT,
        region TEXT,
        amount REAL,
        created_at TEXT,
        is_paid TEXT,
        note TEXT,
        legacy_code TEXT
      )`,
    );
    const insert = db.prepare(
      'INSERT INTO sales (id, order_no, region, amount, created_at, is_paid, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const regions = ['east', 'west', 'north'];
    for (let i = 0; i < 40; i++) {
      const day = String((i % 28) + 1).padStart(2, '0');
      insert.run(
        i + 1,
        `SO-${1000 + i}`,
        regions[i % regions.length],
        (i % 8) * 2.5,
        `2024-01-${day}`,
        i % 2 === 0 ? 'yes' : 'no',
        i === 3 ? 'first note' : null,
      );
    }
    db.close();

    const created = await request(app.getHttpServer())
      .post('/api/v1/datasource/add')
      .set(TOKEN_HEADER, adminToken)
      .send({
        name: `e2e-proposal-ds-${stamp}`,
        description: 'semantic suggestions e2e',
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

    for (const [account, name] of [
      [wsAdminAccount, 'Proposal Ws Admin'],
      [memberAccount, 'Proposal Member'],
    ] as const) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/user')
        .set(TOKEN_HEADER, adminToken)
        .send({
          account,
          password: 'Init1234!',
          email: `${account}@e2e.test`,
          name,
          oid: SEED.defaultWorkspace.id,
          oid_list: [SEED.defaultWorkspace.id],
          status: 1,
        });
      expect(res.status).toBe(200);
    }
    wsAdminUid = (
      await prisma.user.findUniqueOrThrow({
        where: { account: wsAdminAccount },
      })
    ).id;
    const promoted = await request(app.getHttpServer())
      .put('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, adminToken)
      .send({ uid: wsAdminUid, oid: SEED.defaultWorkspace.id, weight: 1 });
    expect(promoted.status).toBe(200);
    wsAdminToken = await login(app, wsAdminAccount, 'Init1234!');
    memberToken = await login(app, memberAccount, 'Init1234!');
  });

  afterAll(async () => {
    // Remove exactly what this suite created — here, not at the tail of a
    // case, so the rows go even when a case fails: the accepted field
    // semantics + the accepted metric + the pending GLOBAL request, then the
    // datasource (its Table rows cascade), then the two users (UserWs rows
    // cascade with them).
    if (!app) return;
    await prisma.fieldSemantic
      .deleteMany({ where: { datasourceId: dsId, tableName: 'sales' } })
      .catch(() => undefined);
    await prisma.metricDef
      .deleteMany({
        where: {
          oid: SEED.defaultWorkspace.id,
          kind: 'atomic',
          code: 'amount_sum',
        },
      })
      .catch(() => undefined);
    await prisma.semanticChangeRequest
      .deleteMany({ where: { proposerUid: wsAdminUid } })
      .catch(() => undefined);
    if (dsId) {
      await prisma.datasource
        .delete({ where: { id: dsId } })
        .catch(() => undefined);
    }
    await prisma.user
      .deleteMany({
        where: { account: { in: [wsAdminAccount, memberAccount] } },
      })
      .catch(() => undefined);
    await app.close();
  });

  it('rejects a plain member and an unknown table', async () => {
    expect((await propose(memberToken)).status).toBe(403);
    const missing = await propose(wsAdminToken, 'no_such_table');
    expect(missing.status).toBe(404);
  });

  it('profiles the table and returns role, enum and metric suggestions with reasons', async () => {
    const res = await propose(wsAdminToken);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<ProposalData>).data;
    expect(data.datasource_id).toBe(dsId);
    expect(data.table_name).toBe('sales');
    expect(data.sampled_rows).toBe(40);
    const byField = (field: string) =>
      data.suggestions.filter((s) => s.field === field);
    const kinds = (field: string) =>
      byField(field).map((s) => `${s.kind}:${s.role ?? ''}`);

    expect(kinds('created_at')).toEqual(['role:time']);
    expect(kinds('region')).toEqual(['role:dimension', 'enum:']);
    expect(
      byField('region').find((s) => s.kind === 'enum')?.enum_values,
    ).toEqual(['east', 'west', 'north']);
    expect(kinds('amount')).toEqual(['role:metric', 'metric:']);
    expect(byField('amount').find((s) => s.kind === 'metric')?.metric).toEqual({
      name: 'amount_sum',
      aggregation: 'SUM',
    });
    // Sorted by confidence: the enum suggestion (0.8) precedes the role (0.7).
    expect(kinds('is_paid')).toEqual(['enum:', 'role:dimension']);
    expect(kinds('id')).toEqual(['role:other']);
    expect(kinds('order_no')).toEqual(['role:other']);
    expect(kinds('note')).toEqual([]);
    for (const s of data.suggestions) {
      expect(s.reason.length).toBeGreaterThan(0);
      expect(s.confidence).toBeGreaterThan(0);
      expect(s.confidence).toBeLessThanOrEqual(1);
    }
  });

  it("reports an all-NULL column as kind 'empty' and refuses to accept it (plan M3)", async () => {
    const res = await propose(wsAdminToken);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<ProposalData>).data;
    const empties = data.suggestions.filter((s) => s.kind === 'empty');
    expect(empties).toHaveLength(1);
    expect(empties[0]).toMatchObject({
      field: 'legacy_code',
      confidence: 1,
      reason_key: 'all_null_table',
    });
    expect(empties[0].reason.length).toBeGreaterThan(0);
    // `note` has one value → not empty; emptiness is a whole-table fact
    expect(data.suggestions.some((s) => s.field === 'note')).toBe(false);
    // the accept DTO does not list the kind → the validation pipe answers 400
    // before anything is written
    const acc = await accept(wsAdminToken, [
      {
        datasource_id: dsId,
        table_name: 'sales',
        field_name: 'legacy_code',
        kind: 'empty',
      },
    ]);
    expect(acc.status).toBe(400);
    expect(
      await prisma.fieldSemantic.count({
        where: {
          datasourceId: dsId,
          tableName: 'sales',
          fieldName: 'legacy_code',
        },
      }),
    ).toBe(0);
  });

  it('bulk-accepts through the governance path and stops re-proposing curated columns', async () => {
    const res = await accept(wsAdminToken, [
      {
        datasource_id: dsId,
        table_name: 'sales',
        field_name: 'created_at',
        kind: 'role',
        role: 'time',
        meaning: '下单日期',
      },
      {
        datasource_id: dsId,
        table_name: 'sales',
        field_name: 'region',
        kind: 'enum',
        role: 'dimension',
        meaning: '销售区域',
        enum_values: ['east', 'west', 'north'],
      },
      {
        datasource_id: dsId,
        table_name: 'sales',
        field_name: 'amount',
        kind: 'metric',
        metric_name: 'amount_sum',
        aggregation: 'SUM',
      },
      // No comment on this column and no meaning typed in → per-item failure.
      {
        datasource_id: dsId,
        table_name: 'sales',
        field_name: 'is_paid',
        kind: 'role',
        role: 'dimension',
      },
    ]);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<AcceptData>).data;
    expect(data.accepted.map((a) => `${a.field_name}:${a.kind}`)).toEqual([
      'created_at:role',
      'region:enum',
      'amount:metric',
    ]);
    expect(
      data.accepted.every((a) => a.applied && typeof a.id === 'number'),
    ).toBe(true);
    expect(data.failed).toHaveLength(1);
    expect(data.failed[0].field_name).toBe('is_paid');
    expect(data.failed[0].error).toContain('is_paid');

    const fields = await prisma.fieldSemantic.findMany({
      where: { datasourceId: dsId, tableName: 'sales', scope: 'WORKSPACE' },
    });
    const created = fields.find((f) => f.fieldName === 'created_at');
    const region = fields.find((f) => f.fieldName === 'region');
    expect(created?.role).toBe('time');
    expect(created?.meaning).toBe('下单日期');
    expect(region?.role).toBe('dimension');
    expect(region?.enumValues).toEqual([
      { value: 'east' },
      { value: 'west' },
      { value: 'north' },
    ]);
    const metric = await prisma.metricDef.findFirst({
      where: {
        oid: SEED.defaultWorkspace.id,
        kind: 'atomic',
        code: 'amount_sum',
      },
    });
    expect(metric?.scope).toBe('WORKSPACE');
    expect(metric?.definition).toMatchObject({
      datasource_id: dsId,
      table_name: 'sales',
      field_name: 'amount',
      aggregation: 'SUM',
    });

    // Curated columns are no longer proposed (any kind).
    const again = (await propose(wsAdminToken))
      .body as ApiEnvelope<ProposalData>;
    const fieldsAgain = new Set(
      again.data.suggestions.map((s) => `${s.field}:${s.kind}`),
    );
    expect(fieldsAgain.has('created_at:role')).toBe(false);
    expect(fieldsAgain.has('region:role')).toBe(false);
    expect(fieldsAgain.has('region:enum')).toBe(false);
    expect(fieldsAgain.has('amount:metric')).toBe(false);
    // The role suggestion for the same column was not accepted, so it stays.
    expect(fieldsAgain.has('amount:role')).toBe(true);
    expect(fieldsAgain.has('id:role')).toBe(true);
  });

  it('files a change request instead of writing a layer the admin does not hold', async () => {
    const res = await accept(wsAdminToken, [
      {
        datasource_id: dsId,
        table_name: 'sales',
        field_name: 'order_no',
        kind: 'role',
        role: 'other',
        meaning: '订单编号',
        scope: 'GLOBAL',
      },
    ]);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<AcceptData>).data;
    expect(data.failed).toEqual([]);
    expect(data.accepted[0].applied).toBe(false);
    const requestId = data.accepted[0].request_id as number;
    expect(typeof requestId).toBe('number');
    const request = await prisma.semanticChangeRequest.findUniqueOrThrow({
      where: { id: requestId },
    });
    expect(request.targetType).toBe('GLOBAL');
    expect(request.action).toBe('upsert');
    expect(request.entityType).toBe('field');
    expect(request.status).toBe('pending');
    expect((request.payload as { field_name?: string }).field_name).toBe(
      'order_no',
    );
    expect(
      await prisma.fieldSemantic.count({
        where: { datasourceId: dsId, fieldName: 'order_no', scope: 'GLOBAL' },
      }),
    ).toBe(0);
  });
});
