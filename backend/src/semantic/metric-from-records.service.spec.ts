// MetricFromRecordsService spec — merging, evidence, exclusion and naming
// against mocked Prisma / DatasourceService; the extractor is pinned by
// liked-sql-aggregates.spec.
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { runAs } from '../testing/request-context';
import { MetricFromRecordsService } from './metric-from-records.service';

function makeSut(
  liked: Array<{ recordId: number; sql: string | null }>,
  definitions: unknown[] = [],
) {
  const prisma = {
    chatFeedback: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          liked.map((l) => ({ recordId: l.recordId, record: { sql: l.sql } })),
        ),
    },
    metricDef: {
      findMany: jest
        .fn()
        .mockResolvedValue(definitions.map((definition) => ({ definition }))),
    },
  };
  const datasourceService = {
    findOne: jest.fn().mockResolvedValue({
      id: 1,
      type: 'sqlite',
      tables: [
        {
          tableName: 'sales',
          fields: [
            {
              fieldName: 'amount',
              fieldComment: '订单金额',
              customComment: null,
            },
            { fieldName: 'id', fieldComment: null, customComment: null },
          ],
        },
        {
          tableName: 'customers',
          fields: [
            { fieldName: 'id', fieldComment: null, customComment: null },
          ],
        },
      ],
    }),
  };
  const service = new MetricFromRecordsService(
    prisma as never,
    datasourceService as never,
  );
  return { service, prisma, datasourceService };
}

describe('MetricFromRecordsService.propose', () => {
  it('needs a request context', async () => {
    const m = makeSut([]);
    await expect(m.service.propose(1)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('merges the same aggregate across records with its evidence, names by the column comment', async () => {
    const m = makeSut([
      { recordId: 10, sql: 'SELECT SUM(amount) FROM sales' },
      {
        recordId: 9,
        sql: 'SELECT region, SUM(amount) FROM sales GROUP BY region',
      },
      { recordId: 8, sql: 'SELECT COUNT(DISTINCT id) FROM customers' },
      { recordId: 7, sql: 'SELECT FROM WHERE' },
    ]);
    const out = await runAs(7, () => m.service.propose(1));
    expect(m.prisma.chatFeedback.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          oid: 7,
          rating: 1,
          record: { chat: { datasourceId: 1 }, sql: { not: null } },
        },
        take: 500,
      }),
    );
    expect(out.scanned).toBe(4);
    expect(out.skipped).toBe(1);
    expect(out.suggestions).toHaveLength(2);
    const sum = out.suggestions[0];
    expect(sum).toMatchObject({
      kind: 'metric',
      field: 'amount',
      table_name: 'sales',
      metric: { name: '订单金额', aggregation: 'SUM' },
      evidence: { record_ids: [10, 9], count: 2 },
    });
    expect(sum.metric.code).toMatch(/^amount_sum$/);
    expect(sum.confidence).toBeCloseTo(0.7);
    expect(out.suggestions[1]).toMatchObject({
      field: 'id',
      table_name: 'customers',
      metric: { name: 'id', aggregation: 'COUNT_DISTINCT' },
      evidence: { count: 1 },
    });
  });

  it('drops aggregates an atomic MetricDef already covers (any scope of the workspace)', async () => {
    const m = makeSut(
      [{ recordId: 1, sql: 'SELECT SUM(amount), MAX(amount) FROM sales' }],
      [
        {
          datasource_id: 1,
          table_name: 'Sales',
          field_name: 'AMOUNT',
          aggregation: 'sum',
        },
      ],
    );
    const out = await runAs(7, () => m.service.propose(1));
    expect(out.suggestions.map((s) => s.metric.aggregation)).toEqual(['MAX']);
  });

  it('a datasource type without a dialect is a 400; a foreign datasource propagates the 404', async () => {
    const m = makeSut([]);
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      type: 'excel?',
      tables: [],
    });
    await expect(runAs(7, () => m.service.propose(1))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    m.datasourceService.findOne.mockRejectedValue(new Error('404'));
    await expect(runAs(7, () => m.service.propose(1))).rejects.toThrow('404');
  });

  it('caps the limit at 5000 and never below 1', async () => {
    const m = makeSut([]);
    await runAs(7, () => m.service.propose(1, 99999));
    expect(m.prisma.chatFeedback.findMany.mock.calls[0][0].take).toBe(5000);
    await runAs(7, () => m.service.propose(1, 0));
    expect(m.prisma.chatFeedback.findMany.mock.calls[1][0].take).toBe(1);
  });
});
