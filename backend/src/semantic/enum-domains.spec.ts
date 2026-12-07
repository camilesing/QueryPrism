import { requestContextStorage } from '../common/context/request-context';
import { loadEnumDomains } from './enum-domains';

const user = { id: 7, oid: 3, weight: 1, account: 'u' };
const run = <T>(fn: () => T): T =>
  requestContextStorage.run({ user } as never, fn);

function row(over: Record<string, unknown>) {
  return {
    tableName: 'orders',
    fieldName: 'status',
    scope: 'WORKSPACE',
    oid: 3,
    ownerUid: 7,
    enabled: true,
    role: 'dimension',
    enumValues: [{ value: 'paid' }, { value: 'shipped', label: '已发货' }],
    ...over,
  };
}

const logger = { warn: jest.fn() } as never;

describe('enum-domains · loadEnumDomains', () => {
  it('returns [] without a request user or table names and never queries', async () => {
    const findMany = jest.fn();
    const prisma = { fieldSemantic: { findMany } } as never;
    expect(
      await requestContextStorage.run(undefined, () =>
        loadEnumDomains(prisma, 5, ['orders'], logger),
      ),
    ).toEqual([]);
    expect(await run(() => loadEnumDomains(prisma, 5, [], logger))).toEqual([]);
    expect(
      await run(() => loadEnumDomains(prisma, 5, [' ', ''], logger)),
    ).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('loads enabled dimension rows of the tables in the actor-visible scopes', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([
        row({ fieldName: 'status' }),
        row({ fieldName: 'channel', enumValues: [{ value: 'app' }] }),
      ]);
    const prisma = { fieldSemantic: { findMany } } as never;
    const out = await run(() =>
      loadEnumDomains(prisma, 5, ['orders', 'orders', 'customers'], logger),
    );
    expect(findMany).toHaveBeenCalledWith({
      where: {
        datasourceId: 5,
        tableName: { in: ['orders', 'customers'] },
        fieldName: { not: '' },
        enabled: true,
        role: 'dimension',
        OR: [
          { scope: 'GLOBAL' },
          { scope: 'WORKSPACE', oid: 3 },
          { scope: 'PERSONAL', oid: 3, ownerUid: 7 },
        ],
      },
    });
    expect(out).toEqual([
      { tableName: 'orders', fieldName: 'status', values: ['paid', 'shipped'] },
      { tableName: 'orders', fieldName: 'channel', values: ['app'] },
    ]);
  });

  it('keeps only the effective row per table.field (PERSONAL over WORKSPACE over GLOBAL)', async () => {
    const findMany = jest.fn().mockResolvedValue([
      row({
        scope: 'GLOBAL',
        oid: null,
        ownerUid: null,
        enumValues: [{ value: 'global' }],
      }),
      row({ enumValues: [{ value: 'workspace' }] }),
      row({
        scope: 'PERSONAL',
        enumValues: [{ value: 'personal' }],
      }),
    ]);
    const prisma = { fieldSemantic: { findMany } } as never;
    expect(
      await run(() => loadEnumDomains(prisma, 5, ['orders'], logger)),
    ).toEqual([
      { tableName: 'orders', fieldName: 'status', values: ['personal'] },
    ]);
  });

  it('drops a field whose effective row has no cached values', async () => {
    const findMany = jest.fn().mockResolvedValue([
      row({ scope: 'GLOBAL', oid: null, ownerUid: null, enumValues: null }),
      row({ scope: 'PERSONAL', enumValues: 'not-an-array' }),
      row({
        fieldName: 'channel',
        enumValues: [{ value: '' }, { value: 'app' }],
      }),
    ]);
    const prisma = { fieldSemantic: { findMany } } as never;
    expect(
      await run(() => loadEnumDomains(prisma, 5, ['orders'], logger)),
    ).toEqual([{ tableName: 'orders', fieldName: 'channel', values: ['app'] }]);
  });

  it('fails open: [] and a warning when the query throws', async () => {
    const warn = jest.fn();
    const prisma = {
      fieldSemantic: {
        findMany: jest.fn().mockRejectedValue(new Error('relation missing')),
      },
    } as never;
    expect(
      await run(() =>
        loadEnumDomains(prisma, 5, ['orders'], { warn } as never),
      ),
    ).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('relation missing'),
    );
  });
});
