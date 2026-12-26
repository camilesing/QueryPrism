// SemanticProposalService spec — the on-demand suggestion pass and the
// governed batch accept, against mocked collaborators (no DB, no connector).
// The pure heuristics live in semantic-proposal.spec; what is locked here is
// the service contract: tenant scoping, the probe/degrade path for enums, the
// "already curated" skip, and the per-item isolation of accept().
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { resolveEmbeddingConfig } from '../common/config/embedding-config';
import { tr } from '../common/i18n/translate';
import { runAs } from '../testing/request-context';
import { SemanticProposalService } from './semantic-proposal.service';

jest.mock('../common/config/embedding-config', () => ({
  resolveEmbeddingConfig: jest.fn(),
}));

const CFG = {
  semanticProposalSampleRows: 200,
  semanticEnumMaxValues: 3,
  semanticEnumScanRows: 10000,
};

const FIELD = {
  id: {
    fieldName: 'id',
    fieldType: 'INTEGER',
    isPrimaryKey: true,
    fieldComment: null,
  },
  status: {
    fieldName: 'status',
    fieldType: 'TEXT',
    isPrimaryKey: false,
    fieldComment: 'Order status',
  },
  amount: {
    fieldName: 'amount',
    fieldType: 'DECIMAL',
    isPrimaryKey: false,
    fieldComment: null,
  },
  created_at: {
    fieldName: 'created_at',
    fieldType: 'TIMESTAMP',
    isPrimaryKey: false,
    fieldComment: null,
  },
  note: {
    fieldName: 'note',
    fieldType: 'TEXT',
    isPrimaryKey: false,
    fieldComment: null,
  },
};

/** Six orders: 3 distinct statuses (uniqueRatio exactly 0.5), repeating
 *  positive amounts (additive), ISO timestamps, and a `note` column with a
 *  single non-null value (below the MIN_NON_NULL=5 heuristic floor). */
const ROWS: unknown[][] = [
  [1, 'active', 10, '2026-01-01', null],
  [2, 'inactive', 20, '2026-01-02', null],
  [3, 'active', 10, '2026-01-03', null],
  [4, 'pending', 20, '2026-01-04', 'x'],
  [5, 'inactive', 10, '2026-01-05', null],
  [6, 'active', 20, '2026-01-06', null],
];

function makeService() {
  const prisma = {
    fieldSemantic: { findMany: jest.fn().mockResolvedValue([]) },
    metricDef: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const connector = {
    getTableSampleData: jest.fn().mockResolvedValue(ROWS),
    sampleDistinct: jest
      .fn()
      .mockResolvedValue(['active', 'inactive', 'pending']),
    execSql: jest.fn(),
  };
  const datasourceService = {
    findOne: jest.fn().mockResolvedValue({
      id: 1,
      type: 'sqlite',
      tables: [{ tableName: 'orders', fields: Object.values(FIELD) }],
    }),
    withConnection: jest.fn(
      (_id: number, fn: (c: typeof connector) => unknown) => fn(connector),
    ),
  };
  const semanticService = {
    upsert: jest.fn().mockResolvedValue({ applied: true, id: 9 }),
  };
  const metricService = {
    upsert: jest.fn().mockResolvedValue({ applied: true, id: 9 }),
  };
  const service = new SemanticProposalService(
    prisma as never,
    datasourceService as never,
    semanticService as never,
    metricService as never,
  );
  return {
    service,
    prisma,
    connector,
    datasourceService,
    semanticService,
    metricService,
  };
}

const kindsOf = (
  result: Awaited<ReturnType<SemanticProposalService['propose']>>,
) => result.suggestions.map((s) => `${s.field}:${s.kind}`);

describe('SemanticProposalService.propose', () => {
  beforeEach(() => {
    (resolveEmbeddingConfig as jest.Mock).mockResolvedValue(CFG);
  });

  it('returns profiled suggestions sorted by confidence desc, then field name', async () => {
    const m = makeService();
    const result = await runAs(7, () => m.service.propose(1, 'orders'));

    expect(result).toMatchObject({
      datasource_id: 1,
      table_name: 'orders',
      sampled_rows: 6,
    });
    // created_at .95 → id/status .80 (field asc) → amount .70 (role, metric)
    expect(kindsOf(result)).toEqual([
      'created_at:role',
      'id:role',
      'status:role',
      'status:enum',
      'amount:role',
      'amount:metric',
    ]);
    const byField = Object.fromEntries(
      result.suggestions.map((s) => [`${s.field}:${s.kind}`, s]),
    );
    expect(byField['created_at:role']).toMatchObject({
      role: 'time',
      confidence: 0.95,
    });
    expect(byField['id:role']).toMatchObject({
      role: 'other',
      confidence: 0.8,
    });
    expect(byField['status:role']).toMatchObject({
      role: 'dimension',
      confidence: 0.8,
    });
    // the enum suggestion carries the probed domain (3 distinct = the cap)
    expect(byField['status:enum']).toMatchObject({
      confidence: 0.8,
      enum_values: ['active', 'inactive', 'pending'],
    });
    expect(byField['amount:metric']).toMatchObject({
      confidence: 0.7,
      metric: { name: 'amount_sum', aggregation: 'SUM' },
    });
    // The reason is rendered through i18n in the USER's language (the test
    // actor is zh-CN) with the profile params interpolated.
    expect(byField['status:role'].reason).toBe(
      await runAs(7, () =>
        Promise.resolve(
          tr('semantic.suggest_reason.categorical_text', {
            count: 3,
            ratio: '50%',
          }),
        ),
      ),
    );
    expect(byField['amount:metric'].reason).toBe(
      await runAs(7, () =>
        Promise.resolve(
          tr('semantic.suggest_reason.numeric_additive', {
            ratio: '100%',
            aggregation: 'SUM',
          }),
        ),
      ),
    );
    // reason_params is internal — never shipped to the admin
    expect(result.suggestions[0]).not.toHaveProperty('reason_params');
  });

  it('ships the column comment (the meaning fallback) and null without one', async () => {
    const m = makeService();
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    // every suggestion of a commented column carries it, so the panel can
    // pre-fill the meaning the accept path would otherwise fall back to
    const status = result.suggestions.filter((s) => s.field === 'status');
    expect(status.length).toBeGreaterThan(0);
    for (const s of status) expect(s.comment).toBe('Order status');
    const uncommented = result.suggestions.filter(
      (s) => s.field === 'created_at' || s.field === 'amount',
    );
    expect(uncommented.length).toBeGreaterThan(0);
    for (const s of uncommented) expect(s.comment).toBeNull();
  });

  it('localizes the reason per user: an en user gets the English message', async () => {
    const m = makeService();
    const result = await runAs({ language: 'en' }, () =>
      m.service.propose(1, 'orders'),
    );
    const statusRole = result.suggestions.find(
      (s) => s.field === 'status' && s.kind === 'role',
    );
    expect(statusRole?.reason).toBe(
      'only 3 distinct values (50% unique) in the sample',
    );
  });

  it('samples through the connector with the configured row caps', async () => {
    const m = makeService();
    await runAs(7, () => m.service.propose(1, 'orders'));
    expect(m.datasourceService.findOne).toHaveBeenCalledWith(1);
    expect(m.connector.getTableSampleData).toHaveBeenCalledWith('orders', 200);
    expect(m.connector.sampleDistinct).toHaveBeenCalledTimes(1);
    expect(m.connector.sampleDistinct).toHaveBeenCalledWith(
      'orders',
      'status',
      10000,
    );
  });

  it('scopes the curated-column lookup to the current workspace oid', async () => {
    const m = makeService();
    await runAs(42, () => m.service.propose(1, 'orders'));
    expect(m.prisma.fieldSemantic.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          oid: 42,
          datasourceId: 1,
          tableName: 'orders',
        }),
      }),
    );
    expect(m.prisma.metricDef.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ oid: 42, kind: 'atomic' }),
      }),
    );
  });

  it('does not propose a column that is already curated (role, enum or metric)', async () => {
    const m = makeService();
    m.prisma.fieldSemantic.findMany.mockResolvedValue([
      { fieldName: 'status', role: 'dimension', enumValues: ['active'] },
      { fieldName: 'created_at', role: 'time', enumValues: null },
    ]);
    m.prisma.metricDef.findMany.mockResolvedValue([
      {
        definition: {
          table_name: 'orders',
          field_name: 'amount',
          aggregation: 'SUM',
        },
      },
      {
        definition: {
          table_name: 'other',
          field_name: 'id',
          aggregation: 'MAX',
        },
      },
    ]);
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(kindsOf(result)).toEqual(['id:role', 'amount:role']);
    // nothing enum-shaped is left, so the DISTINCT probe is skipped entirely
    expect(m.connector.sampleDistinct).not.toHaveBeenCalled();
  });

  it('drops an enum whose DISTINCT probe finds more values than the enum cap (3)', async () => {
    const m = makeService();
    m.connector.sampleDistinct.mockResolvedValue([
      'active',
      'inactive',
      'pending',
      'other',
    ]);
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(kindsOf(result)).toEqual([
      'created_at:role',
      'id:role',
      'status:role',
      'amount:role',
      'amount:metric',
    ]);
  });

  it('degrades gracefully when the DISTINCT probe fails: the role suggestion stays', async () => {
    const m = makeService();
    m.connector.sampleDistinct.mockRejectedValue(
      new Error('permission denied'),
    );
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(kindsOf(result)).toContain('status:role');
    expect(kindsOf(result)).not.toContain('status:enum');
  });

  it('normalizes probed values: numbers → text, trimmed, de-duplicated, blanks dropped', async () => {
    const m = makeService();
    m.connector.sampleDistinct.mockResolvedValue([1, '1', ' 2 ', 2, '', '   ']);
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(
      result.suggestions.find((s) => s.kind === 'enum')?.enum_values,
    ).toEqual(['1', '2']);
  });

  it('applies the MIN_NON_NULL floor: a column with fewer than 5 values is never suggested', async () => {
    const m = makeService();
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(result.suggestions.some((s) => s.field === 'note')).toBe(false);
  });

  it('401s when no user is bound to the request context (before touching the datasource)', async () => {
    const m = makeService();
    await expect(m.service.propose(1, 'orders')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(m.datasourceService.findOne).not.toHaveBeenCalled();
  });

  it('404s when the table is not part of the datasource', async () => {
    const m = makeService();
    await expect(runAs(7, () => m.service.propose(1, 'nope'))).rejects.toThrow(
      NotFoundException,
    );
  });

  it('400s when the table has no field metadata yet (sync the datasource first)', async () => {
    const m = makeService();
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      tables: [{ tableName: 'orders', fields: [] }],
    });
    await expect(
      runAs(7, () => m.service.propose(1, 'orders')),
    ).rejects.toThrow(BadRequestException);
    expect(m.datasourceService.withConnection).not.toHaveBeenCalled();
  });
});

describe('SemanticProposalService.accept', () => {
  const item = (over: Record<string, unknown>) => ({
    datasource_id: 1,
    table_name: 'orders',
    field_name: 'amount',
    kind: 'metric',
    ...over,
  });

  it('accepts a metric item: field-derived code, WORKSPACE scope and definition', async () => {
    const m = makeService();
    const out = await m.service.accept([item({ aggregation: 'SUM' })]);
    expect(m.metricService.upsert).toHaveBeenCalledWith({
      name: 'amount',
      code: 'amount_sum',
      kind: 'atomic',
      scope: 'WORKSPACE',
      definition: {
        datasource_id: 1,
        table_name: 'orders',
        field_name: 'amount',
        aggregation: 'SUM',
      },
    });
    expect(out).toEqual({
      accepted: [
        {
          datasource_id: 1,
          table_name: 'orders',
          field_name: 'amount',
          kind: 'metric',
          applied: true,
          id: 9,
        },
      ],
      failed: [],
    });
    expect(m.semanticService.upsert).not.toHaveBeenCalled();
  });

  it('honours an explicit metric_name and a non-default aggregation', async () => {
    const m = makeService();
    await m.service.accept([
      item({
        metric_name: 'order_total',
        aggregation: 'MAX',
        scope: 'GLOBAL',
      }) as never,
    ]);
    expect(m.metricService.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'order_total',
        scope: 'GLOBAL',
        definition: expect.objectContaining({ aggregation: 'MAX' }),
      }),
    );
  });

  it('defaults the aggregation to SUM when the item omits it', async () => {
    const m = makeService();
    await m.service.accept([item({})]);
    expect(m.metricService.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'amount_sum',
        definition: expect.objectContaining({ aggregation: 'SUM' }),
      }),
    );
  });

  it('surfaces a filed change request as applied:false + request_id', async () => {
    const m = makeService();
    m.metricService.upsert.mockResolvedValue({ applied: false, request_id: 4 });
    const out = await m.service.accept([item({})]);
    expect(out.accepted).toEqual([
      expect.objectContaining({
        kind: 'metric',
        applied: false,
        request_id: 4,
      }),
    ]);
  });

  it('accepts a role/enum item through semanticService.upsert with the given meaning', async () => {
    const m = makeService();
    await m.service.accept([
      item({
        field_name: 'status',
        kind: 'enum',
        meaning: 'Order lifecycle',
        enum_values: ['active', 'inactive'],
        scope: 'PERSONAL',
      }),
    ]);
    expect(m.semanticService.upsert).toHaveBeenCalledWith({
      entity_type: 'field',
      scope: 'PERSONAL',
      datasource_id: 1,
      table_name: 'orders',
      field_name: 'status',
      // an enum item without an explicit role defaults to a dimension
      role: 'dimension',
      meaning: 'Order lifecycle',
      enum_values: [{ value: 'active' }, { value: 'inactive' }],
    });
  });

  it('keeps an explicit role when the item carries one', async () => {
    const m = makeService();
    await m.service.accept([
      item({
        field_name: 'created_at',
        kind: 'role',
        role: 'time',
        meaning: 'Created',
      }),
    ]);
    expect(m.semanticService.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'time', enum_values: undefined }),
    );
  });

  it('falls back to the column comment when meaning is blank, reading the table once per accept', async () => {
    const m = makeService();
    await m.service.accept([
      item({
        field_name: 'status',
        kind: 'role',
        role: 'dimension',
        meaning: '   ',
      }),
      item({ field_name: 'status', kind: 'enum', enum_values: ['active'] }),
    ]);
    expect(m.semanticService.upsert).toHaveBeenCalledTimes(2);
    expect(m.semanticService.upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ meaning: 'Order status' }),
    );
    expect(m.semanticService.upsert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ meaning: 'Order status' }),
    );
    // comment cache: both items share one datasource read
    expect(m.datasourceService.findOne).toHaveBeenCalledTimes(1);
  });

  it('fails only the item that has neither a meaning nor a column comment', async () => {
    const m = makeService();
    const out = await m.service.accept([
      item({ field_name: 'amount', kind: 'role', role: 'metric' }),
      item({ field_name: 'status', kind: 'role', role: 'dimension' }),
    ]);
    expect(out.failed).toEqual([
      expect.objectContaining({
        field_name: 'amount',
        error: tr('semantic.suggest_meaning_required', { field: 'amount' }),
      }),
    ]);
    expect(out.accepted).toEqual([
      expect.objectContaining({ field_name: 'status', applied: true }),
    ]);
    expect(m.semanticService.upsert).toHaveBeenCalledTimes(1);
  });

  it('isolates a failing item: its error is reported, the others still apply', async () => {
    const m = makeService();
    m.semanticService.upsert
      .mockRejectedValueOnce(new Error('layer locked'))

      .mockRejectedValueOnce('ECONNRESET')
      .mockResolvedValueOnce({ applied: true, id: 11 });
    const out = await m.service.accept([
      item({
        field_name: 'status',
        kind: 'role',
        role: 'dimension',
        meaning: 'a',
      }),
      item({
        field_name: 'created_at',
        kind: 'role',
        role: 'time',
        meaning: 'b',
      }),
      item({ field_name: 'id', kind: 'role', role: 'other', meaning: 'c' }),
    ]);
    expect(out.failed.map((f) => f.error)).toEqual([
      'layer locked',
      'ECONNRESET',
    ]);
    expect(out.accepted).toEqual([
      expect.objectContaining({ field_name: 'id', id: 11 }),
    ]);
  });

  it('returns empty buckets for an empty batch (boundary)', async () => {
    const m = makeService();
    await expect(m.service.accept([])).resolves.toEqual({
      accepted: [],
      failed: [],
    });
    expect(m.metricService.upsert).not.toHaveBeenCalled();
    expect(m.semanticService.upsert).not.toHaveBeenCalled();
  });
});

describe('SemanticProposalService.propose — all-null columns (plan M3)', () => {
  beforeEach(() => {
    (resolveEmbeddingConfig as jest.Mock).mockResolvedValue(CFG);
  });

  /** ROWS with `note` NULL in every row (6 ≥ MIN_NON_NULL). */
  const NOTE_ALL_NULL: unknown[][] = ROWS.map((r) => [
    r[0],
    r[1],
    r[2],
    r[3],
    null,
  ]);

  it('counts an all-null column over the whole table and reports kind empty on 0', async () => {
    const m = makeService();
    m.connector.getTableSampleData.mockResolvedValue(NOTE_ALL_NULL);
    m.connector.execSql.mockResolvedValue({ columns: ['c0'], rows: [['0']] });
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(m.connector.execSql).toHaveBeenCalledTimes(1);
    expect(m.connector.execSql.mock.calls[0][0]).toBe(
      'SELECT COUNT("note") AS "c0" FROM "orders"',
    );
    const empty = result.suggestions.find((s) => s.kind === 'empty');
    expect(empty).toMatchObject({
      field: 'note',
      confidence: 1,
      reason_key: 'all_null_table',
    });
    expect(empty?.reason.length).toBeGreaterThan(0);
    // the other columns are proposed as before
    expect(kindsOf(result)).toContain('status:enum');
  });

  it('a column with values in the table is never reported empty', async () => {
    const m = makeService();
    m.connector.getTableSampleData.mockResolvedValue(NOTE_ALL_NULL);
    m.connector.execSql.mockResolvedValue({ columns: ['c0'], rows: [['3']] });
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(result.suggestions.filter((s) => s.kind === 'empty')).toEqual([]);
  });

  it('a sample shorter than MIN_NON_NULL rows is not probed', async () => {
    const m = makeService();
    m.connector.getTableSampleData.mockResolvedValue([
      [1, null, null, null, null],
      [2, null, null, null, null],
    ]);
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(m.connector.execSql).not.toHaveBeenCalled();
    expect(result.suggestions).toEqual([]);
  });

  it('probes at most 20 columns per table per run, in one statement', async () => {
    const m = makeService();
    const fields = Array.from({ length: 25 }, (_, i) => ({
      fieldName: `c${i}`,
      fieldType: 'TEXT',
      isPrimaryKey: false,
      fieldComment: null,
    }));
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      type: 'sqlite',
      tables: [{ tableName: 'wide', fields }],
    });
    m.connector.getTableSampleData.mockResolvedValue(
      Array.from({ length: 6 }, () => fields.map(() => null)),
    );
    m.connector.execSql.mockResolvedValue({
      columns: [],
      rows: [Array.from({ length: 20 }, () => '0')],
    });
    const result = await runAs(7, () => m.service.propose(1, 'wide'));
    expect(m.connector.execSql).toHaveBeenCalledTimes(1);
    const sql = m.connector.execSql.mock.calls[0][0] as string;
    expect(sql.match(/COUNT\(/g)).toHaveLength(20);
    expect(sql).toContain('"c19"');
    expect(sql).not.toContain('"c20"');
    const empties = result.suggestions.filter((s) => s.kind === 'empty');
    expect(empties).toHaveLength(20);
    expect(empties.map((s) => s.field).sort()).toEqual(
      Array.from({ length: 20 }, (_, i) => `c${i}`).sort(),
    );
  });

  it('a failed / timed-out COUNT yields no empty suggestions and no error', async () => {
    const m = makeService();
    m.connector.getTableSampleData.mockResolvedValue(NOTE_ALL_NULL);
    m.connector.execSql.mockRejectedValue(new Error('statement timeout'));
    const result = await runAs(7, () => m.service.propose(1, 'orders'));
    expect(result.suggestions.filter((s) => s.kind === 'empty')).toEqual([]);
    expect(kindsOf(result)).toContain('status:enum');
  });
});
