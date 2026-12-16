// DatasourceService spec — table-relation versions (save / restore / compare)
// and recallTables (keyword-fused vector ranking + degradation). Module boot
// + mocks live in src/testing/datasource-service-harness.ts.
import type { INestApplication } from '@nestjs/common';
import type { DatasourceService } from './datasource.service';
import type { PrismaService } from '../database/prisma.service';
import {
  bootstrapDatasourceModule,
  embeddingMock,
  mockDatasourceRow,
  resetDatasourceMocks,
  vectorMock,
} from '../testing/datasource-service-harness';

describe('DatasourceService — relation versions and table recall', () => {
  let service: DatasourceService;
  let prismaService: PrismaService;
  let app: INestApplication;

  beforeAll(async () => {
    ({ service, prismaService, app } = await bootstrapDatasourceModule());
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(resetDatasourceMocks);

  // MetaDataImprove M3: every relation save is versioned in one transaction.
  describe('saveTableRelation versioning', () => {
    function mockTx(owned: boolean) {
      const tx = {
        datasource: {
          findFirst: jest.fn().mockResolvedValue(owned ? { id: 1 } : null),
          update: jest.fn().mockResolvedValue({ relationVersion: 3 }),
        },
        datasourceRelationVersion: {
          create: jest.fn().mockResolvedValue({ id: 9 }),
        },
      };
      jest
        .spyOn(prismaService, '$transaction')
        .mockImplementation((arg: unknown) =>
          typeof arg === 'function'
            ? (arg as (client: unknown) => Promise<unknown>)(tx)
            : Promise.all(arg as Promise<unknown>[]),
        );
      return tx;
    }

    it('increments the version and appends a snapshot', async () => {
      const tx = mockTx(true);
      const edges = [{ id: 'e1', shape: 'edge' }];

      await expect(service.saveTableRelation(1, edges)).resolves.toEqual({
        success: true,
        edges,
        version: 3,
      });
      expect(tx.datasource.findFirst).toHaveBeenCalledWith({
        where: { id: 1, oid: 1 },
        select: { id: true },
      });
      expect(tx.datasource.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: {
          tableRelation: edges,
          relationVersion: { increment: 1 },
        },
        select: { relationVersion: true },
      });
      expect(tx.datasourceRelationVersion.create).toHaveBeenCalledWith({
        data: {
          datasourceId: 1,
          version: 3,
          snapshot: edges,
          changedBy: 1,
        },
      });
    });

    it('rejects a datasource outside the current workspace', async () => {
      mockTx(false);
      await expect(service.saveTableRelation(2, [])).rejects.toThrow(
        '数据源 #2 不存在',
      );
    });
  });

  // MetaDataImprove M3 follow-up: restore appends a new version, compare
  // diffs the normalized FK edges of two saved snapshots.
  describe('relation version restore / compare', () => {
    const edgeA = {
      fromTable: 'orders',
      fromField: 'user_id',
      toTable: 'users',
      toField: 'id',
    };
    const edgeB = {
      fromTable: 'orders',
      fromField: 'product_id',
      toTable: 'products',
      toField: 'id',
    };

    function mockRestoreTx(snapshot: unknown) {
      const tx = {
        datasource: {
          findFirst: jest.fn().mockResolvedValue({ id: 1 }),
          update: jest.fn().mockResolvedValue({ relationVersion: 4 }),
        },
        datasourceRelationVersion: {
          findFirst: jest
            .fn()
            .mockResolvedValue(
              snapshot === null ? null : { id: 7, version: 2, snapshot },
            ),
          create: jest.fn().mockResolvedValue({ id: 10 }),
        },
      };
      jest
        .spyOn(prismaService, '$transaction')
        .mockImplementation((arg: unknown) =>
          typeof arg === 'function'
            ? (arg as (client: unknown) => Promise<unknown>)(tx)
            : Promise.all(arg as Promise<unknown>[]),
        );
      return tx;
    }

    it('restores a snapshot as a new version and keeps changedBy/note', async () => {
      const tx = mockRestoreTx([edgeA]);

      await expect(service.restoreTableRelation(1, 2)).resolves.toEqual({
        success: true,
        version: 4,
        restoredFrom: 2,
      });
      expect(tx.datasource.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: {
          tableRelation: [edgeA],
          relationVersion: { increment: 1 },
        },
        select: { relationVersion: true },
      });
      expect(tx.datasourceRelationVersion.create).toHaveBeenCalledWith({
        data: {
          datasourceId: 1,
          version: 4,
          snapshot: [edgeA],
          changedBy: 1,
          note: '从版本 2 恢复',
        },
      });
    });

    it('404s an unknown snapshot version', async () => {
      mockRestoreTx(null);
      await expect(service.restoreTableRelation(1, 9)).rejects.toThrow(
        '数据源 #1 不存在关系版本 9',
      );
    });

    it('compares a saved version against the newest snapshot by default', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue({ id: 1 } as never);
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findFirst')
        .mockResolvedValue({ version: 3 } as never);
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findMany')
        .mockResolvedValue([
          { version: 3, snapshot: [edgeA, edgeB] },
          { version: 2, snapshot: [edgeA] },
        ] as never);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([] as never);

      await expect(service.compareTableRelation(1, 2)).resolves.toEqual({
        fromVersion: 2,
        toVersion: 3,
        added: [edgeB],
        removed: [],
      });
      expect(prismaService.table.findMany).toHaveBeenCalledWith({
        where: { datasourceId: 1 },
        select: {
          id: true,
          tableName: true,
          fields: { select: { id: true, fieldName: true } },
        },
      });
    });

    it('compares two explicit versions in either direction', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue({ id: 1 } as never);
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findFirst')
        .mockResolvedValue({ version: 2 } as never);
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findMany')
        .mockResolvedValue([
          { version: 2, snapshot: [edgeA, edgeB] },
          { version: 1, snapshot: [edgeA] },
        ] as never);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([] as never);

      await expect(service.compareTableRelation(1, 2, 1)).resolves.toEqual({
        fromVersion: 2,
        toVersion: 1,
        added: [],
        removed: [edgeB],
      });
    });

    it('404s an unknown from-version', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue({ id: 1 } as never);
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findFirst')
        .mockResolvedValue({ version: 1 } as never);
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findMany')
        .mockResolvedValue([{ version: 1, snapshot: [] }] as never);

      await expect(service.compareTableRelation(1, 7)).rejects.toThrow(
        '数据源 #1 不存在关系版本 7',
      );
    });
  });

  describe('recallTables (keyword-fused ranking)', () => {
    // recallTables verifies datasource ownership before touching table rows.
    beforeEach(() => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
    });
    const now = new Date();
    const mkTable = (id: number, tableName: string, extra: object = {}) =>
      ({
        id,
        datasourceId: 1,
        tableName,
        tableComment: null,
        customComment: null,
        checked: true,
        embedding: null,
        createdAt: now,
        updatedAt: now,
        fields: [],
        ...extra,
      }) as never;
    const table5 = mkTable(5, 'users');
    const table6 = mkTable(6, 'orders');
    // explicit snapshot so the tests never read the real SystemVariable table
    const cfg = {
      tableEnabled: true,
      tableAlpha: 0.4,
      tableTopK: 3,
      datasourceCount: 10,
    };

    beforeEach(() => {
      embeddingMock.available = true;
      vectorMock.available = true;
      embeddingMock.embed.mockResolvedValue([0.1, 0.2, 0.3]);
    });

    it('pure-vector pass keeps cosine order (no keywords)', async () => {
      vectorMock.search.mockReturnValue([
        { id: 5, distance: 0.1 },
        { id: 6, distance: 0.5 },
        { id: 5, distance: 0.9 }, // dedup is the DB map's job — same id twice
      ]);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([table5, table6]);

      const result = await service.recallTables(1, '用户订单', { config: cfg });
      expect(result.map((t) => t.id)).toEqual([5, 6]);
    });

    it('caps the result at topK', async () => {
      vectorMock.search.mockReturnValue([
        { id: 5, distance: 0.1 },
        { id: 6, distance: 0.5 },
      ]);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([table5, table6]);

      const result = await service.recallTables(1, 'q', {
        config: cfg,
        topK: 1,
      });
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe(5);
    });

    it('an explicitly named table outranks higher-vector distractors', async () => {
      const salesOrder = mkTable(7, 'sales_order');
      vectorMock.search.mockReturnValue([
        { id: 5, distance: 0.05 },
        { id: 6, distance: 0.1 },
        { id: 7, distance: 1.5 },
      ]);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([table5, table6, salesOrder]);

      // keyword hit + question mention both target sales_order
      const result = await service.recallTables(1, '查 sales_order 表的订单', {
        keywords: 'sales_order',
        config: cfg,
      });
      expect(result[0].tableName).toBe('sales_order');
    });

    it('an explicit mention survives even without keywords (vector-only)', async () => {
      const salesOrder = mkTable(7, 'sales_order');
      vectorMock.search.mockReturnValue([
        { id: 5, distance: 0.05 },
        { id: 7, distance: 1.5 },
      ]);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([table5, salesOrder]);

      const result = await service.recallTables(1, '查 sales_order', {
        config: cfg,
        topK: 1,
      });
      expect(result.map((t) => t.tableName)).toEqual(['sales_order']);
    });

    it('caps the result at the snapshot tableTopK when no topK is passed', async () => {
      const extras = [
        mkTable(7, 'a_table'),
        mkTable(8, 'b_table'),
        mkTable(9, 'c_table'),
      ];
      vectorMock.search.mockReturnValue([
        { id: 5, distance: 0.1 },
        { id: 6, distance: 0.2 },
        { id: 7, distance: 0.3 },
        { id: 8, distance: 0.4 },
        { id: 9, distance: 0.5 },
      ]);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([table5, table6, ...extras]);

      // The width is a runtime parameter: five candidates, two kept.
      const result = await service.recallTables(1, '随便问点东西', {
        config: { ...cfg, tableTopK: 2 },
      });
      expect(result.map((t) => t.id)).toEqual([5, 6]);
    });

    it('keyword scores always join the fusion (there is no keyword switch)', async () => {
      vectorMock.search.mockReturnValue([
        { id: 5, distance: 0.1 },
        { id: 6, distance: 0.2 },
      ]);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([table5, table6]);

      // `orders` is an exact keyword hit on table 6, so it outranks the
      // nearer-vector table 5 even though the question does not name it.
      const result = await service.recallTables(1, '统计一下', {
        keywords: 'orders',
        config: cfg,
      });
      expect(result.map((t) => t.id)).toEqual([6, 5]);
    });

    it('a vector failure zeroes vector scores but keeps every candidate', async () => {
      embeddingMock.embed.mockRejectedValue(new Error('upstream down'));
      const salesOrder = mkTable(7, 'sales_order');
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([table5, table6, salesOrder]);

      // keyword ranking still orders; nothing is dropped
      const result = await service.recallTables(1, '统计销售额', {
        keywords: 'sales_order,销售额',
        config: cfg,
      });
      expect(result).toHaveLength(3);
      expect(result[0].tableName).toBe('sales_order');
    });

    it('returns [] when tableEnabled is off (pre-filter layer skipped)', async () => {
      const result = await service.recallTables(1, 'q', {
        config: { ...cfg, tableEnabled: false },
      });
      expect(result).toEqual([]);
      expect(vectorMock.search).not.toHaveBeenCalled();
    });

    it('returns [] when embedding or vector is unavailable', async () => {
      embeddingMock.available = false;
      expect(await service.recallTables(1, 'q', { config: cfg })).toEqual([]);
      embeddingMock.available = true;
      vectorMock.available = false;
      expect(await service.recallTables(1, 'q', { config: cfg })).toEqual([]);
      expect(vectorMock.search).not.toHaveBeenCalled();
    });

    it('returns [] for an empty question', async () => {
      const result = await service.recallTables(1, '   ', { config: cfg });
      expect(result).toEqual([]);
      expect(embeddingMock.embed).not.toHaveBeenCalled();
    });
  });

  describe('recallTables — outer degradation', () => {
    it('returns [] when the table read itself fails (nothing is dropped)', async () => {
      embeddingMock.available = true;
      vectorMock.available = true;
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockRejectedValue(new Error('db down'));

      await expect(
        service.recallTables(1, '问', {
          config: {
            tableEnabled: true,
            tableAlpha: 0.4,
            tableTopK: 3,
            datasourceCount: 10,
            clarifyEnabled: true,
            clarifyTableThreshold: 3,
            clarifyMaxSelect: 3,
            clarifyMaxRounds: 1,
            semanticEnabled: true,
            semanticMaxTables: 3,
            semanticEnumMaxValues: 50,
            semanticEnumScanRows: 10000,
            semanticEnumCooldown: 60,
            metricEnabled: true,
            metricMaxDefinitions: 5,
            namingEnabled: true,
            joinBridgeMaxHops: 2,
            quotaMaxRows: 1000,
            cacheEnabled: false,
            cacheTtlSeconds: 300,
            retryMaxRounds: 4,
          },
        }),
      ).resolves.toEqual([]);
    });
  });

  describe('getTableRelation / getTableRelationVersions', () => {
    it('returns the saved edge list ([] when never saved)', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValueOnce(
          mockDatasourceRow({
            tableRelation: [
              {
                fromTable: 'orders',
                fromField: 'user_id',
                toTable: 'users',
                toField: 'id',
              },
            ],
          }),
        )
        .mockResolvedValueOnce(mockDatasourceRow({ tableRelation: null }));
      await expect(service.getTableRelation(1)).resolves.toEqual([
        {
          fromTable: 'orders',
          fromField: 'user_id',
          toTable: 'users',
          toField: 'id',
        },
      ]);
      await expect(service.getTableRelation(1)).resolves.toEqual([]);
    });

    it('paginates history with normalized bounds (page>=1, size<=100)', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
      const findMany = jest
        .spyOn(prismaService.datasourceRelationVersion, 'findMany')
        .mockResolvedValue([
          {
            id: 3,
            version: 3,
            snapshot: [],
            changedBy: 1,
            note: null,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ] as never);
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'count')
        .mockResolvedValue(25);
      jest
        .spyOn(prismaService, '$transaction')
        .mockImplementation((arg: unknown) =>
          Array.isArray(arg)
            ? Promise.all(arg as Promise<unknown>[])
            : (arg as (c: unknown) => Promise<unknown>)(prismaService),
        );

      const out = await service.getTableRelationVersions(1, 0, 500);
      expect(out).toMatchObject({
        current_page: 1,
        page_size: 100,
        total_count: 25,
      });
      expect(out.data[0]).toMatchObject({ id: 3, version: 3 });
      expect(findMany).toHaveBeenCalledWith({
        where: { datasourceId: 1 },
        orderBy: { version: 'desc' },
        skip: 0,
        take: 100,
        select: {
          id: true,
          version: true,
          snapshot: true,
          changedBy: true,
          note: true,
          createdAt: true,
        },
      });
    });
  });

  describe('relation restore / compare — ownership + missing-target arms', () => {
    it('404s restoring when the datasource is outside the workspace', async () => {
      const tx = {
        datasource: {
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest.fn(),
        },
        datasourceRelationVersion: { findFirst: jest.fn(), create: jest.fn() },
      };
      jest
        .spyOn(prismaService, '$transaction')
        .mockImplementation((arg: unknown) =>
          (arg as (c: unknown) => Promise<unknown>)(tx),
        );

      await expect(service.restoreTableRelation(1, 2)).rejects.toThrow(
        '数据源 #1 不存在',
      );
    });

    it('404s compare when no snapshot exists at all', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findFirst')
        .mockResolvedValue(null);

      await expect(service.compareTableRelation(1, 2)).rejects.toThrow(
        '数据源 #1 不存在关系版本 2',
      );
    });

    it('404s compare when the to-version row is missing', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findFirst')
        .mockResolvedValue({ version: 3 } as never);
      jest
        .spyOn(prismaService.datasourceRelationVersion, 'findMany')
        .mockResolvedValue([{ version: 2, snapshot: [] }] as never);
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([] as never);

      await expect(service.compareTableRelation(1, 2)).rejects.toThrow(
        '数据源 #1 不存在关系版本 3',
      );
    });
  });
});
