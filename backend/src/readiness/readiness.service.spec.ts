// Readiness spec (semantic-layer plan M6): the pure verdict table over every
// fail / warn / ok combination, and the service's fact gathering against
// mocked Prisma / LlmService / VectorService.
import { UnauthorizedException } from '@nestjs/common';
import { runAs } from '../testing/request-context';
import {
  ReadinessService,
  buildReadiness,
  isUsableDatasource,
  type ReadinessFacts,
} from './readiness.service';

const allOk: ReadinessFacts = {
  usableDatasources: 1,
  checkedTables: 3,
  fkEdges: 2,
  semanticRows: 5,
  llmUsable: true,
  vectorAvailable: true,
  dailyLimit: 1000,
};
const statusOf = (f: ReadinessFacts, key: string) =>
  buildReadiness(f).checks.find((c) => c.key === key)?.status;

describe('buildReadiness', () => {
  it('everything in place → ready, every check ok', () => {
    const r = buildReadiness(allOk);
    expect(r.ready).toBe(true);
    expect(r.checks.map((c) => c.status)).toEqual(Array(7).fill('ok'));
    expect(r.checks.map((c) => c.key)).toEqual([
      'datasource',
      'tables',
      'llm',
      'relations',
      'semantic',
      'vector',
      'budget',
    ]);
  });

  it.each([
    ['datasource', { usableDatasources: 0 }],
    ['tables', { checkedTables: 0 }],
    ['llm', { llmUsable: false }],
  ] as const)('%s failing blocks readiness', (key, over) => {
    const r = buildReadiness({ ...allOk, ...over });
    expect(r.ready).toBe(false);
    expect(statusOf({ ...allOk, ...over }, key)).toBe('fail');
    expect(
      r.checks.filter((c) => c.status === 'fail').map((c) => c.key),
    ).toEqual([key]);
  });

  it.each([
    ['relations', { fkEdges: 0 }],
    ['semantic', { semanticRows: 0 }],
    ['vector', { vectorAvailable: false }],
    ['budget', { dailyLimit: 0 }],
  ] as const)('%s warning keeps readiness', (key, over) => {
    const r = buildReadiness({ ...allOk, ...over });
    expect(r.ready).toBe(true);
    expect(statusOf({ ...allOk, ...over }, key)).toBe('warn');
    expect(
      r.checks.filter((c) => c.status === 'warn').map((c) => c.key),
    ).toEqual([key]);
  });

  it('no budget row means unlimited (ok); details are localized strings', () => {
    expect(statusOf({ ...allOk, dailyLimit: null }, 'budget')).toBe('ok');
    expect(statusOf({ ...allOk, dailyLimit: 1 }, 'budget')).toBe('ok');
    expect(buildReadiness(allOk).checks[0].detail.length).toBeGreaterThan(0);
  });
});

describe('isUsableDatasource', () => {
  it('needs a non-blank configuration', () => {
    expect(isUsableDatasource({ configuration: '{"db":"x"}' })).toBe(true);
    expect(isUsableDatasource({ configuration: null })).toBe(false);
    expect(isUsableDatasource({ configuration: '  ' })).toBe(false);
  });
});

describe('ReadinessService.check', () => {
  function makeSut(
    over: Partial<{
      datasources: unknown[];
      tableRows: number;
      fieldRows: number;
      budget: { dailyLimit: number } | null;
      model: unknown;
      vectorAvailable: boolean;
    }> = {},
  ) {
    const prisma = {
      datasource: {
        findMany: jest.fn().mockResolvedValue(over.datasources ?? []),
      },
      tableSemantic: {
        count: jest.fn().mockResolvedValue(over.tableRows ?? 0),
      },
      fieldSemantic: {
        count: jest.fn().mockResolvedValue(over.fieldRows ?? 0),
      },
      queryBudget: {
        findFirst: jest.fn().mockResolvedValue(over.budget ?? null),
      },
    };
    const llm = {
      resolveModel: jest.fn().mockResolvedValue(over.model ?? null),
    };
    const vector = { available: over.vectorAvailable ?? false };
    return {
      service: new ReadinessService(
        prisma as never,
        llm as never,
        vector as never,
      ),
      prisma,
      llm,
    };
  }

  it('needs a request context', async () => {
    const m = makeSut();
    await expect(m.service.check()).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('counts usable datasources, checked tables and normalized FK edges for the oid', async () => {
    const m = makeSut({
      datasources: [
        {
          configuration: '{"db":"a"}',
          tableRelation: [
            {
              fromTable: 'orders',
              fromField: 'customer_id',
              toTable: 'customers',
              toField: 'id',
            },
          ],
          tables: [
            {
              id: 1,
              tableName: 'orders',
              checked: true,
              fields: [{ id: 11, fieldName: 'customer_id' }],
            },
            {
              id: 2,
              tableName: 'customers',
              checked: true,
              fields: [{ id: 21, fieldName: 'id' }],
            },
            { id: 3, tableName: 'hidden', checked: false, fields: [] },
          ],
        },
        {
          configuration: null,
          tableRelation: null,
          tables: [{ id: 9, tableName: 'x', checked: true, fields: [] }],
        },
      ],
      tableRows: 2,
      fieldRows: 1,
      budget: { dailyLimit: 500 },
      model: { model: { id: 1 } },
      vectorAvailable: true,
    });
    const report = await runAs(7, () => m.service.check());
    expect(m.prisma.datasource.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { oid: 7 } }),
    );
    expect(report.ready).toBe(true);
    expect(report.checks.map((c) => `${c.key}:${c.status}`)).toEqual([
      'datasource:ok',
      'tables:ok',
      'llm:ok',
      'relations:ok',
      'semantic:ok',
      'vector:ok',
      'budget:ok',
    ]);
    // the unusable datasource's checked table still counts as a checked table
    // (the schema can hold it) — only the datasource check is about usability
  });

  it('a workspace with a 0 default budget and nothing else is not ready, with every warning', async () => {
    const m = makeSut({ budget: { dailyLimit: 0 } });
    const report = await runAs(8, () => m.service.check());
    expect(report.ready).toBe(false);
    expect(report.checks.map((c) => c.status)).toEqual([
      'fail',
      'fail',
      'fail',
      'warn',
      'warn',
      'warn',
      'warn',
    ]);
    expect(m.llm.resolveModel).toHaveBeenCalledTimes(1);
  });
});
