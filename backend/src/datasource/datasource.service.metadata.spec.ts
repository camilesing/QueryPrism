// DatasourceService spec — metadata reads and edits: getMSchema, tableList /
// fieldList, editTable / editField, previewData and exportDsSchema. Module
// boot + mocks live in src/testing/datasource-service-harness.ts.
import type { INestApplication } from '@nestjs/common';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import type { DatasourceService } from './datasource.service';
import type { PrismaService } from '../database/prisma.service';
import { encryptFrontendConfig } from './frontend-config-crypto';
import {
  bootstrapDatasourceModule,
  embeddingMock,
  mockDatasourceRow,
  resetDatasourceMocks,
  vectorMock,
} from '../testing/datasource-service-harness';

describe('DatasourceService — metadata reads and edits', () => {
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

  describe('getMSchema', () => {
    it('builds a compact M-Schema honoring checked, comments, and FKs', async () => {
      const now = new Date();
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          name: 'shop',
          tableRelation: [
            {
              fromTable: 'orders',
              fromField: 'user_id',
              toTable: 'users',
              toField: 'id',
            },
          ],
          tables: [
            {
              id: 1,
              datasourceId: 1,
              tableName: 'users',
              tableComment: null,
              customComment: '用户表',
              checked: true,
              embedding: null,
              createdAt: now,
              updatedAt: now,
              fields: [
                {
                  id: 1,
                  tableId: 1,
                  fieldName: 'id',
                  fieldType: 'INTEGER',
                  fieldComment: null,
                  customComment: null,
                  isPrimaryKey: true,
                  fieldIndex: 0,
                  checked: true,
                  createdAt: now,
                  updatedAt: now,
                },
                {
                  id: 2,
                  tableId: 1,
                  fieldName: 'name',
                  fieldType: 'TEXT',
                  fieldComment: 'display name',
                  customComment: null,
                  isPrimaryKey: false,
                  fieldIndex: 1,
                  checked: true,
                  createdAt: now,
                  updatedAt: now,
                },
                {
                  id: 3,
                  tableId: 1,
                  fieldName: 'secret',
                  fieldType: 'TEXT',
                  fieldComment: null,
                  customComment: null,
                  isPrimaryKey: false,
                  fieldIndex: 2,
                  checked: false,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            },
            {
              id: 2,
              datasourceId: 1,
              tableName: 'orders',
              tableComment: null,
              customComment: null,
              checked: true,
              embedding: null,
              createdAt: now,
              updatedAt: now,
              fields: [
                {
                  id: 4,
                  tableId: 2,
                  fieldName: 'user_id',
                  fieldType: 'INTEGER',
                  fieldComment: null,
                  customComment: null,
                  isPrimaryKey: false,
                  fieldIndex: 0,
                  checked: true,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            },
          ],
        }),
      );

      const schema = await service.getMSchema(1);

      expect(schema).toContain('# Table: users # 用户表');
      expect(schema).toContain('id INTEGER (PK)');
      expect(schema).toContain('name TEXT # display name');
      // A checked:false field must never reach the LLM.
      expect(schema).not.toContain('secret');
      expect(schema).toContain('【Foreign keys】');
      expect(schema).toContain('orders(user_id) -> users(id)');
    });

    it('narrows to the given tableIds when provided (checked still applies)', async () => {
      const now = new Date();
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          name: 'shop',
          tableRelation: null,
          tables: [
            {
              id: 1,
              datasourceId: 1,
              tableName: 'users',
              tableComment: null,
              customComment: null,
              checked: true,
              embedding: null,
              createdAt: now,
              updatedAt: now,
              fields: [],
            },
            {
              id: 2,
              datasourceId: 1,
              tableName: 'orders',
              tableComment: null,
              customComment: null,
              checked: true,
              embedding: null,
              createdAt: now,
              updatedAt: now,
              fields: [],
            },
          ],
        }),
      );

      // Only the users table (id=1) is requested — orders must be omitted.
      const schema = await service.getMSchema(1, [1]);
      expect(schema).toContain('# Table: users');
      expect(schema).not.toContain('# Table: orders');
    });
  });

  describe('tableList / fieldList (persisted rows)', () => {
    beforeEach(() => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
    });

    it('tableList returns Table rows ordered by tableName', async () => {
      const now = new Date();
      jest.spyOn(prismaService.table, 'findMany').mockResolvedValue([
        {
          id: 1,
          datasourceId: 5,
          tableName: 'a',
          tableComment: null,
          customComment: null,
          checked: true,
          embedding: null,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      const rows = await service.tableList(5);
      expect(prismaService.table.findMany).toHaveBeenCalledWith({
        where: { datasourceId: 5 },
        orderBy: { tableName: 'asc' },
      });
      expect(rows[0].tableName).toBe('a');
    });

    it('fieldList returns Field rows ordered by fieldIndex (id = TABLE id)', async () => {
      const now = new Date();
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([
        {
          id: 1,
          tableId: 7,
          fieldName: 'id',
          fieldType: 'INTEGER',
          fieldComment: null,
          customComment: null,
          isPrimaryKey: true,
          fieldIndex: 0,
          checked: true,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      const rows = await service.fieldList(7);
      expect(prismaService.field.findMany).toHaveBeenCalledWith({
        where: {
          tableId: 7,
          table: { datasource: { oid: 1 } },
        },
        orderBy: { fieldIndex: 'asc' },
      });
      expect(rows[0].fieldName).toBe('id');
    });

    it('fieldList applies a substring LIKE filter when fieldName is given', async () => {
      const now = new Date();
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([
        {
          id: 1,
          tableId: 7,
          fieldName: 'user_id',
          fieldType: 'INTEGER',
          fieldComment: null,
          customComment: null,
          isPrimaryKey: false,
          fieldIndex: 0,
          checked: true,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await service.fieldList(7, 'user');
      // SQLite's `contains` compiles to LIKE (ASCII-case-insensitive by
      // default). `mode: 'insensitive'` is unsupported on SQLite — see the
      // service comment + §88.
      expect(prismaService.field.findMany).toHaveBeenCalledWith({
        where: {
          tableId: 7,
          table: { datasource: { oid: 1 } },
          fieldName: { contains: 'user', mode: 'insensitive' },
        },
        orderBy: { fieldIndex: 'asc' },
      });
    });
  });

  describe('editTable / editField (persist ONLY checked + custom_comment by id)', () => {
    // Both edits verify the row's owning datasource before updating, inside
    // one interactive transaction (run here on the same spied client).
    let txSpy: jest.SpyInstance;
    beforeEach(() => {
      txSpy = jest
        .spyOn(prismaService, '$transaction')
        .mockImplementation(((fn: (tx: PrismaService) => unknown) =>
          fn(prismaService)) as never);
      jest
        .spyOn(prismaService.table, 'findFirst')
        .mockResolvedValue({ id: 10 } as never);
      jest
        .spyOn(prismaService.field, 'findFirst')
        .mockResolvedValue({ id: 20 } as never);
    });
    afterEach(() => txSpy.mockRestore());

    it('editTable updates checked + custom_comment only (ignores table_name)', async () => {
      const updateSpy = jest
        .spyOn(prismaService.table, 'update')
        .mockResolvedValue({} as never);
      await service.editTable({
        id: 10,
        table_name: 'orders',
        table_comment: '销售',
        custom_comment: '订单',
        checked: false,
      });
      expect(updateSpy).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { customComment: '订单', checked: false },
      });
    });

    it('editTable updates only provided fields', async () => {
      const updateSpy = jest
        .spyOn(prismaService.table, 'update')
        .mockResolvedValue({} as never);
      await service.editTable({ id: 10, checked: true });
      expect(updateSpy).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { checked: true },
      });
    });

    it('editTable re-embeds with the EFFECTIVE comment (custom wins) — 9e6070e8 invalidation', async () => {
      embeddingMock.available = true;
      embeddingMock.embed.mockResolvedValue([0.1, 0.2]);
      jest.spyOn(prismaService.table, 'update').mockResolvedValue({
        id: 10,
        tableName: 'orders',
        tableComment: '销售',
        customComment: '订单',
      } as never);
      await service.editTable({ id: 10, custom_comment: '订单' });
      // flush the fire-and-forget embedTable
      await new Promise((r) => setImmediate(r));
      expect(embeddingMock.embed).toHaveBeenCalledWith('orders\n订单');
      // second update persists the embedding column (source of truth)
      expect(prismaService.table.update).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { embedding: [0.1, 0.2] },
      });
    });

    it('editField updates checked + custom_comment only (ignores field_type)', async () => {
      const updateSpy = jest
        .spyOn(prismaService.field, 'update')
        .mockResolvedValue({} as never);
      await service.editField({
        id: 20,
        field_name: 'uid',
        field_type: 'BIGINT',
        field_comment: 'fk',
        custom_comment: '外键',
        checked: true,
      });
      expect(updateSpy).toHaveBeenCalledWith({
        where: { id: 20 },
        data: { customComment: '外键', checked: true },
      });
    });

    it('editTable runs the ownership read + update in ONE transaction', async () => {
      jest.spyOn(prismaService.table, 'update').mockResolvedValue({} as never);
      await service.editTable({ id: 10, checked: true });
      expect(txSpy).toHaveBeenCalledTimes(1);
    });

    it('editField runs the ownership read + update in ONE transaction', async () => {
      jest.spyOn(prismaService.field, 'update').mockResolvedValue({} as never);
      await service.editField({ id: 20, checked: true });
      expect(txSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('previewData (sample rows projected to checked fields)', () => {
    let testDbPath: string;
    beforeEach(() => {
      testDbPath = `/tmp/test-prev-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec(
        'CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, price REAL)',
      );
      db.exec(
        "INSERT INTO products (id, name, price) VALUES (1, 'apple', 1.5)",
      );
      db.close();
    });
    afterEach(() => {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('returns {fields, data, sql} projected to checked fields (body.fields ignored)', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      const now = new Date();
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue({
        id: 9,
        datasourceId: 1,
        tableName: 'products',
        tableComment: null,
        customComment: null,
        checked: true,
        embedding: null,
        createdAt: now,
        updatedAt: now,
      });
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([
        {
          id: 1,
          tableId: 9,
          fieldName: 'id',
          fieldType: 'INTEGER',
          fieldComment: null,
          customComment: null,
          isPrimaryKey: true,
          fieldIndex: 0,
          checked: true,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 2,
          tableId: 9,
          fieldName: 'name',
          fieldType: 'TEXT',
          fieldComment: null,
          customComment: null,
          isPrimaryKey: false,
          fieldIndex: 1,
          checked: true,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 3,
          tableId: 9,
          fieldName: 'price',
          fieldType: 'REAL',
          fieldComment: null,
          customComment: null,
          isPrimaryKey: false,
          fieldIndex: 2,
          checked: false,
          createdAt: now,
          updatedAt: now,
        },
      ]);

      const result = await service.previewData(1, { table: { id: 9 } });
      expect(result.fields).toEqual(['id', 'name']);
      expect(Array.isArray(result.data)).toBe(true);
      expect(result.data.length).toBe(1);
      expect(result.data[0].name).toBe('apple');
      expect(result.data[0].price).toBeUndefined();
      expect(typeof result.sql).toBe('string');
    });

    it('returns empty {fields:[], data:[], sql:""} when the table has no checked fields', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      const now = new Date();
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue({
        id: 9,
        datasourceId: 1,
        tableName: 'products',
        tableComment: null,
        customComment: null,
        checked: true,
        embedding: null,
        createdAt: now,
        updatedAt: now,
      });
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([]);

      const result = await service.previewData(1, { table: { id: 9 } });
      expect(result).toEqual({ fields: [], data: [], sql: '' });
    });

    it('rejects a table that belongs to another datasource (97d29a4d IDOR)', async () => {
      const now = new Date();
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue({
        id: 9,
        datasourceId: 2, // path says ds 1 — mismatch
        tableName: 'products',
        tableComment: null,
        customComment: null,
        checked: true,
        embedding: null,
        createdAt: now,
        updatedAt: now,
      });

      await expect(
        service.previewData(1, { table: { id: 9 } }),
      ).rejects.toThrow('不属于数据源');
    });
  });

  describe('exportDsSchema (xlsx blob)', () => {
    it('returns a non-empty xlsx Buffer for a real datasource', async () => {
      const now = new Date();
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ name: 'shop' }));
      jest.spyOn(prismaService.table, 'findMany').mockResolvedValue([
        {
          id: 1,
          datasourceId: 1,
          tableName: 'users',
          customComment: '用户表',
          checked: true,
          embedding: null,
          createdAt: now,
          updatedAt: now,
        } as never,
      ]);
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([
        {
          id: 1,
          tableId: 1,
          fieldName: 'id',
          customComment: null,
          fieldIndex: 0,
          checked: true,
          createdAt: now,
          updatedAt: now,
        } as never,
      ]);
      const buf = await service.exportDsSchema(1);
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.length).toBeGreaterThan(0);
      // xlsx is a zip — starts with the PK magic bytes 0x50 0x4b.
      expect(buf.subarray(0, 2).toString('ascii')).toBe('PK');
    });

    it('returns a template Buffer for id=0', async () => {
      const buf = await service.exportDsSchema(0);
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.subarray(0, 2).toString('ascii')).toBe('PK');
    });

    it('throws 400 when the datasource has no tables', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ name: 'empty' }));
      jest.spyOn(prismaService.table, 'findMany').mockResolvedValue([]);
      await expect(service.exportDsSchema(1)).rejects.toThrow();
    });
  });

  describe('editTable / editField — ownership + embed arms', () => {
    let txSpy: jest.SpyInstance;
    beforeEach(() => {
      txSpy = jest
        .spyOn(prismaService, '$transaction')
        .mockImplementation(((fn: (tx: PrismaService) => unknown) =>
          fn(prismaService)) as never);
    });
    afterEach(() => txSpy.mockRestore());

    it('editTable 404s a table outside the workspace', async () => {
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue(null);
      await expect(service.editTable({ id: 10 })).rejects.toThrow(
        '表 #10 不存在',
      );
    });

    it('editField 404s a field outside the workspace', async () => {
      jest.spyOn(prismaService.field, 'findFirst').mockResolvedValue(null);
      await expect(service.editField({ id: 20 })).rejects.toThrow(
        '字段 #20 不存在',
      );
    });

    it('editTable tolerates an embed failure (fire-and-forget warn only)', async () => {
      embeddingMock.available = true;
      embeddingMock.embed.mockRejectedValue(new Error('embed down'));
      jest
        .spyOn(prismaService.table, 'findFirst')
        .mockResolvedValue({ id: 10 } as never);
      const tblUpdate = jest
        .spyOn(prismaService.table, 'update')
        .mockResolvedValue({
          id: 10,
          tableName: 'orders',
          tableComment: '销售',
          customComment: null,
        } as never);

      await expect(
        service.editTable({ id: 10, checked: true }),
      ).resolves.toBeUndefined();
      await new Promise((r) => setImmediate(r)); // flush the warn
      expect(tblUpdate).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { checked: true },
      });
    });

    it('editTable re-embeds with the tableComment when customComment is null', async () => {
      embeddingMock.available = true;
      embeddingMock.embed.mockResolvedValue([0.1, 0.2]);
      vectorMock.available = true;
      jest
        .spyOn(prismaService.table, 'findFirst')
        .mockResolvedValue({ id: 10 } as never);
      const tblUpdate = jest
        .spyOn(prismaService.table, 'update')
        .mockResolvedValue({
          id: 10,
          tableName: 'orders',
          tableComment: '销售',
          customComment: null,
        } as never);

      await service.editTable({ id: 10, custom_comment: null });
      await new Promise((r) => setImmediate(r)); // flush the re-embed

      expect(embeddingMock.embed).toHaveBeenCalledWith('orders\n销售');
      expect(tblUpdate).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { embedding: [0.1, 0.2] },
      });
      expect(vectorMock.upsert).toHaveBeenCalledWith('table', 10, [0.1, 0.2]);
    });
  });

  describe('tableList — ownership guard', () => {
    it('404s a datasource outside the workspace', async () => {
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(null);
      await expect(service.tableList(5)).rejects.toThrow('数据源 #5 不存在');
    });
  });
});
