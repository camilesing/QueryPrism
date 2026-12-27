// DatasourceService spec — connection checks (testConnection, checkByConf,
// checkById) and the table / field sync flows (syncTables, syncTable,
// chooseTables, syncFieldsByTableId). Module boot + mocks live in
// src/testing/datasource-service-harness.ts; the sqlite cases run against real
// throwaway files via better-sqlite3.
import type { INestApplication } from '@nestjs/common';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import type { DatasourceService } from './datasource.service';
import type { PrismaService } from '../database/prisma.service';
import type { DbConnectorFactory } from './db-connector/db-connector.factory';
import { encryptFrontendConfig } from './frontend-config-crypto';
import {
  bootstrapDatasourceModule,
  embeddingMock,
  makeSqliteDb,
  mockDatasourceRow,
  queryCacheMock,
  resetDatasourceMocks,
  spySyncDelegates,
} from '../testing/datasource-service-harness';

describe('DatasourceService — connection checks and table / field sync', () => {
  let service: DatasourceService;
  let prismaService: PrismaService;
  let factory: DbConnectorFactory;
  let app: INestApplication;

  beforeAll(async () => {
    ({ service, prismaService, factory, app } =
      await bootstrapDatasourceModule());
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(resetDatasourceMocks);

  describe('testConnection (integration via real better-sqlite3)', () => {
    let testDbPath: string;

    beforeEach(() => {
      testDbPath = `/tmp/test-ds-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec(
        'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
      );
      db.close();

      // testConnection persists datasource.status — keep the real DB untouched.
      jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue({} as never);
    });

    afterEach(() => {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('connects to a real SQLite file and reports its version', async () => {
      const configuration = factory.encryptConfiguration({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration }));

      const result = await service.testConnection(1);

      expect(result.success).toBe(true);
      expect(result.version).toContain('SQLite');
    });

    it('reports a failure (never throws) for an unopenable path', async () => {
      const configuration = factory.encryptConfiguration({
        db: '/nonexistent-dir-does-not-exist/x.db',
      });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration }));

      // The product contract is "the user gets a failure RESULT, not a 500":
      // the SQLite connector stashes the open error and testConnection must
      // resolve with success:false (a rejection here would surface as a 500).
      const result = await service.testConnection(1);

      expect(result).toMatchObject({ success: false });
    });
  });

  // ─── §96 action-style route service methods ───────────────────────────
  describe('checkByConf / getTablesByConf / getSchemaByConf', () => {
    let testDbPath: string;
    beforeEach(() => {
      testDbPath = `/tmp/test-ds-conf-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
      db.close();
    });
    afterEach(() => {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('checkByConf returns true for a reachable sqlite config', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      const ok = await service.checkByConf({
        type: 'sqlite',
        configuration: conf,
      });
      expect(ok).toBe(true);
    });

    it('checkByConf returns false for an unopenable path (never throws)', async () => {
      const ok = await service.checkByConf({
        type: 'sqlite',
        configuration: encryptFrontendConfig({
          db: '/nonexistent-dir-does-not-exist/x.db',
        }),
      });
      expect(ok).toBe(false);
    });

    it('checkByConf returns false for an unsupported type', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      const ok = await service.checkByConf({
        type: 'unknown-engine',
        configuration: conf,
      });
      expect(ok).toBe(false);
    });

    it('getTablesByConf returns [{tableName, tableComment}] (camelCase)', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      const tables = await service.getTablesByConf({
        type: 'sqlite',
        configuration: conf,
      });
      expect(Array.isArray(tables)).toBe(true);
      expect(
        (tables as { tableName: string }[]).some(
          (t) => t.tableName === 'users',
        ),
      ).toBe(true);
    });

    it('getSchemaByConf returns [] for sqlite (no schema layer)', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      const schemas = await service.getSchemaByConf({
        type: 'sqlite',
        configuration: conf,
      });
      expect(schemas).toEqual([]);
    });
  });

  describe('checkById / getTables / getFields (stored datasource)', () => {
    let testDbPath: string;
    beforeEach(() => {
      testDbPath = `/tmp/test-ds-id-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL)');
      db.close();
    });
    afterEach(() => {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('checkById returns true for a reachable stored datasource', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue({} as never);
      const ok = await service.checkById(1);
      expect(ok).toBe(true);
    });

    it('checkById returns false for a missing datasource (404 → false)', async () => {
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(null);
      const ok = await service.checkById(999);
      expect(ok).toBe(false);
    });

    it('getTables returns [{tableName, tableComment}] (camelCase)', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      const tables = await service.getTables(1);
      expect(
        (tables as { tableName: string }[]).some(
          (t) => t.tableName === 'orders',
        ),
      ).toBe(true);
    });

    it('getFields returns [{fieldName, fieldType, fieldComment}] (camelCase)', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      const fields = await service.getFields(1, 'orders');
      expect(
        (fields as { fieldName: string }[]).some((f) => f.fieldName === 'id'),
      ).toBe(true);
      expect(
        (fields as { fieldName: string }[]).some(
          (f) => f.fieldName === 'total',
        ),
      ).toBe(true);
    });
  });

  describe('syncTables (integration via real better-sqlite3)', () => {
    it('syncs tables and fields from a real SQLite file', async () => {
      const testDbPath = `/tmp/test-sync-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE);
        CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, user_id INTEGER);
      `);
      db.close();

      const configuration = factory.encryptConfiguration({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(
          mockDatasourceRow({ name: 'Test DB', configuration }),
        );

      const tableRow = {
        id: 100,
        datasourceId: 1,
        tableName: '',
        tableComment: null,
      } as never;
      jest.spyOn(prismaService.table, 'findMany').mockResolvedValue([]);
      jest.spyOn(prismaService.table, 'create').mockResolvedValue(tableRow);
      jest.spyOn(prismaService.table, 'update').mockResolvedValue(tableRow);
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([]);
      jest
        .spyOn(prismaService.field, 'deleteMany')
        .mockResolvedValue({ count: 0 });
      jest
        .spyOn(prismaService.field, 'create')
        .mockResolvedValue({ id: 1 } as never);
      jest
        .spyOn(prismaService.field, 'update')
        .mockResolvedValue({ id: 1 } as never);

      const result = await service.syncTables(1);

      expect(result.success).toBe(true);
      expect(result.tableCount).toBe(2);

      if (fs.existsSync(testDbPath)) {
        fs.unlinkSync(testDbPath);
      }
    });
  });

  describe('syncTable (reconcile incoming selection against persisted rows)', () => {
    let testDbPath: string;
    beforeEach(() => {
      testDbPath = `/tmp/test-sync-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec(
        'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL)',
      );
      db.close();
    });
    afterEach(() => {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('updates tableComment on existing, inserts new, deletes unlisted', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      const existingTable = {
        id: 50,
        datasourceId: 1,
        tableName: 'users',
        tableComment: null,
        customComment: 'old remark',
        checked: true,
      } as never;
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      // the stored rows are read once (by name) before the plan is applied
      const findManySpy = jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([existingTable]);
      const updateSpy = jest
        .spyOn(prismaService.table, 'update')
        .mockResolvedValue(existingTable);
      const createSpy = jest
        .spyOn(prismaService.table, 'create')
        .mockResolvedValue({ id: 60 } as never);
      const tableDeleteSpy = jest
        .spyOn(prismaService.table, 'deleteMany')
        .mockResolvedValue({ count: 1 });
      jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue(mockDatasourceRow({}));
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([]);
      const fieldDeleteSpy = jest
        .spyOn(prismaService.field, 'deleteMany')
        .mockResolvedValue({ count: 0 });
      jest
        .spyOn(prismaService.field, 'create')
        .mockResolvedValue({ id: 1 } as never);
      jest.spyOn(prismaService.field, 'update').mockResolvedValue({} as never);

      await service.syncTable(1, [
        { table_name: 'users', table_comment: '用户表' },
        { table_name: 'orders', table_comment: '订单表' },
      ]);

      expect(findManySpy).toHaveBeenCalledTimes(1);
      // every write ran inside ONE transaction
      expect(prismaService.$transaction).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledWith({
        where: { id: 50 },
        data: { tableComment: '用户表' },
      });
      expect(createSpy).toHaveBeenCalledWith({
        data: {
          datasourceId: 1,
          tableName: 'orders',
          tableComment: '订单表',
          customComment: '订单表',
          checked: true,
        },
      });
      // unlisted tables go by name in the same transaction; their fields
      // cascade (Field.tableId onDelete: Cascade) — no separate field delete
      expect(tableDeleteSpy).toHaveBeenCalledWith({
        where: {
          datasourceId: 1,
          tableName: { notIn: ['users', 'orders'] },
        },
      });
      expect(fieldDeleteSpy).not.toHaveBeenCalled();
      expect(prismaService.datasource.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { num: '2/2' },
      });
    });

    it('deletes all tables + fields when incoming list is empty', async () => {
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      const fieldDeleteSpy = jest
        .spyOn(prismaService.field, 'deleteMany')
        .mockResolvedValue({ count: 0 });
      const tableDeleteSpy = jest
        .spyOn(prismaService.table, 'deleteMany')
        .mockResolvedValue({ count: 0 });

      jest.spyOn(prismaService.table, 'findMany').mockResolvedValue([]);
      jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue(mockDatasourceRow({}));
      await service.syncTable(1, []);

      // one transaction: every table goes (fields cascade), num is 0/2
      expect(prismaService.$transaction).toHaveBeenCalledTimes(1);
      expect(tableDeleteSpy).toHaveBeenCalledWith({
        where: { datasourceId: 1 },
      });
      expect(fieldDeleteSpy).not.toHaveBeenCalled();
      expect(prismaService.datasource.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { num: '0/2' },
      });
    });
  });

  describe('chooseTables (check connection then syncTable)', () => {
    it('throws when the datasource connection is unreachable', async () => {
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          configuration: encryptFrontendConfig({
            db: '/nonexistent-dir-does-not-exist/x.db',
          }),
        }),
      );
      jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue({} as never);
      await expect(
        service.chooseTables(1, [{ table_name: 'users' }]),
      ).rejects.toThrow();
    });

    it('returns {success:true} + syncs when the connection is ok', async () => {
      const testDbPath = `/tmp/test-choose-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY)');
      db.close();
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue({} as never);
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue(null);
      jest
        .spyOn(prismaService.table, 'create')
        .mockResolvedValue({ id: 1 } as never);
      jest.spyOn(prismaService.table, 'findMany').mockResolvedValue([]);
      jest
        .spyOn(prismaService.table, 'deleteMany')
        .mockResolvedValue({ count: 0 });
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([]);
      jest
        .spyOn(prismaService.field, 'deleteMany')
        .mockResolvedValue({ count: 0 });
      jest
        .spyOn(prismaService.field, 'create')
        .mockResolvedValue({ id: 1 } as never);
      jest.spyOn(prismaService.field, 'update').mockResolvedValue({} as never);

      const result = await service.chooseTables(1, [
        { table_name: 'users', table_comment: '用户' },
      ]);
      expect(result).toEqual({ success: true });
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });
  });

  describe('syncFieldsByTableId (re-sync fields for a single table)', () => {
    it("re-syncs fields from the source DB for the table's datasource", async () => {
      const testDbPath = `/tmp/test-syncf-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, sku TEXT)');
      db.close();
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue({
        id: 9,
        datasourceId: 1,
        tableName: 'items',
        tableComment: null,
        customComment: null,
        checked: true,
        embedding: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([]);
      jest
        .spyOn(prismaService.field, 'deleteMany')
        .mockResolvedValue({ count: 0 });
      const createSpy = jest
        .spyOn(prismaService.field, 'create')
        .mockResolvedValue({ id: 1 } as never);
      jest.spyOn(prismaService.field, 'update').mockResolvedValue({} as never);
      const semanticDisable = jest.spyOn(
        prismaService.fieldSemantic,
        'updateMany',
      );

      await service.syncFieldsByTableId(9);
      expect(createSpy).toHaveBeenCalled();
      // nothing was dropped → no semantic row touched (SEM-STALE)
      expect(semanticDisable).not.toHaveBeenCalled();
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('throws when the table no longer exists in the source DB', async () => {
      const testDbPath = `/tmp/test-syncf2-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
      const db = new Database(testDbPath);
      db.exec('CREATE TABLE keep (id INTEGER PRIMARY KEY)');
      db.close();
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue({
        id: 9,
        datasourceId: 1,
        tableName: 'dropped',
        customComment: null,
        checked: true,
        embedding: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      await expect(service.syncFieldsByTableId(9)).rejects.toThrow();
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });
  });

  describe('syncTables — existing-table arm + dead connection', () => {
    it('updates an existing Table row (custom comment survives) and survives an embed failure', async () => {
      const testDbPath = makeSqliteDb(
        'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)',
      );
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          configuration: encryptFrontendConfig({ db: testDbPath }),
        }),
      );
      jest
        .spyOn(prismaService.table, 'findMany')
        .mockResolvedValue([
          { id: 50, tableName: 'users', customComment: '自定义备注' } as never,
        ]);
      const tblUpdate = jest
        .spyOn(prismaService.table, 'update')
        .mockResolvedValue({ id: 50 } as never);
      jest
        .spyOn(prismaService.field, 'findMany')
        .mockResolvedValue([] as never);
      jest
        .spyOn(prismaService.field, 'deleteMany')
        .mockResolvedValue({ count: 0 });
      jest
        .spyOn(prismaService.field, 'create')
        .mockResolvedValue({ id: 1 } as never);
      jest.spyOn(prismaService.field, 'update').mockResolvedValue({} as never);
      embeddingMock.available = true;
      embeddingMock.embed.mockRejectedValue(new Error('embed down'));

      await expect(service.syncTables(1)).resolves.toMatchObject({
        success: true,
        tableCount: 1,
      });
      // sqlite exposes no table comments — sync still refreshes the column
      expect(tblUpdate).toHaveBeenCalledWith({
        where: { id: 50 },
        data: { tableComment: null },
      });
      await new Promise((r) => setImmediate(r)); // flush the embed warn
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('throws 500 on a dead connection but still bumps the cache revision', async () => {
      queryCacheMock(app).bumpRevision.mockClear();
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          oid: 1,
          configuration: encryptFrontendConfig({
            db: '/nonexistent-dir-does-not-exist/x.db',
          }),
        }),
      );

      await expect(service.syncTables(1)).rejects.toThrow('同步失败');
      expect(queryCacheMock(app).bumpRevision).toHaveBeenCalledWith(1);
    });
  });

  describe('previewData / syncFieldsByTableId — missing-row guards', () => {
    it('previewData 404s an unknown table id', async () => {
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue(null);
      await expect(
        service.previewData(1, { table: { id: 9 } }),
      ).rejects.toThrow('表 #9 不存在');
    });

    it('syncFieldsByTableId 404s an unknown table id', async () => {
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue(null);
      await expect(service.syncFieldsByTableId(9)).rejects.toThrow(
        '表 #9 不存在',
      );
    });
  });

  describe('syncFieldsByTableId — field merge + embed degradation', () => {
    it('deletes stale fields, updates survivors, creates new ones; embed failure tolerated', async () => {
      const testDbPath = makeSqliteDb(
        'CREATE TABLE items (id INTEGER PRIMARY KEY, sku TEXT)',
      );
      jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue({
        id: 9,
        datasourceId: 1,
        tableName: 'items',
        customComment: null,
        tableComment: '物',
      } as never);
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          oid: 1,
          configuration: encryptFrontendConfig({ db: testDbPath }),
        }),
      );
      jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([
        { id: 1, fieldName: 'gone' },
        { id: 2, fieldName: 'sku' },
      ] as never);
      const fieldDelete = jest
        .spyOn(prismaService.field, 'deleteMany')
        .mockResolvedValue({ count: 1 });
      // SEM-STALE: 'gone' takes its semantic row down with it
      const semanticDisable = jest
        .spyOn(prismaService.fieldSemantic, 'updateMany')
        .mockResolvedValue({ count: 1 });
      const fieldUpdate = jest
        .spyOn(prismaService.field, 'update')
        .mockResolvedValue({} as never);
      const fieldCreate = jest
        .spyOn(prismaService.field, 'create')
        .mockResolvedValue({ id: 3 } as never);
      embeddingMock.available = true;
      embeddingMock.embed.mockRejectedValue(new Error('embed down'));

      await expect(service.syncFieldsByTableId(9)).resolves.toBeUndefined();
      // 'gone' no longer exists in the source; 'sku' refreshes in place;
      // 'id' is new (created).
      expect(fieldDelete).toHaveBeenCalledWith({ where: { id: { in: [1] } } });
      // the semantic row of the dropped column is disabled in the SAME
      // transaction, by the table's (datasourceId, tableName, fieldName) key
      expect(semanticDisable).toHaveBeenCalledWith({
        where: {
          datasourceId: 1,
          tableName: 'items',
          fieldName: { in: ['gone'] },
          enabled: true,
        },
        data: { enabled: false },
      });
      expect(fieldUpdate).toHaveBeenCalledWith({
        where: { id: 2 },
        data: expect.objectContaining({ fieldType: 'TEXT' }),
      });
      expect(fieldCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ fieldName: 'id', isPrimaryKey: true }),
      });
      await new Promise((r) => setImmediate(r)); // flush the embed warn
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });
  });

  describe('syncTable — embed degradation', () => {
    it('tolerates an embed failure during the selection sync (warn only)', async () => {
      const testDbPath = makeSqliteDb(
        'CREATE TABLE users (id INTEGER PRIMARY KEY)',
      );
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          oid: 1,
          configuration: encryptFrontendConfig({ db: testDbPath }),
        }),
      );
      spySyncDelegates(prismaService);
      embeddingMock.available = true;
      embeddingMock.embed.mockRejectedValue(new Error('embed down'));

      await expect(
        service.syncTable(1, [{ table_name: 'users', table_comment: '用户' }]),
      ).resolves.toBeUndefined();
      await new Promise((r) => setImmediate(r)); // flush the warn
      expect(prismaService.table.create).toHaveBeenCalled();
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });
  });
});
