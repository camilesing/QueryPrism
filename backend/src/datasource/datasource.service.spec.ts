// DatasourceService spec — row lifecycle (create / findAll / findOne / update /
// remove), configuration storage, findByOid, connector passthrough, the execSql
// funnel and workspace resolution. Module boot + mocks live in
// src/testing/datasource-service-harness.ts; the sqlite cases run against real
// throwaway files via better-sqlite3.
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import * as fs from 'fs';
import { DatasourceService } from './datasource.service';
import type { PrismaService } from '../database/prisma.service';
import type { DbConnectorFactory } from './db-connector/db-connector.factory';
import { encryptFrontendConfig } from './frontend-config-crypto';
import { appendLimit } from './db-connector/limit-clause';
import { effectiveSqlHash } from '../quota/quota-policy';
import {
  bootstrapDatasourceModule,
  embeddingMock,
  excelStoreMock,
  makeSqliteDb,
  mockDatasourceRow,
  queryCacheMock,
  resetDatasourceMocks,
  spySyncDelegates,
  vectorMock,
} from '../testing/datasource-service-harness';

describe('DatasourceService — row lifecycle, configuration storage, connector + execSql', () => {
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

  // create() counts same-name rows before inserting; an un-spied delegate
  // stays on the real client (no DB in this suite), so default it to "no
  // duplicate" here — the duplicate-name case overrides the spy to 1.
  beforeEach(() => {
    jest.spyOn(prismaService.datasource, 'count').mockResolvedValue(0);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ─── Phase 10 §95: configuration stored verbatim (frontend pre-encrypts) ──
  describe('create / update — configuration storage', () => {
    it('create refuses a duplicate name within the workspace (400)', async () => {
      jest.spyOn(prismaService.datasource, 'count').mockResolvedValue(1);
      const createSpy = jest.spyOn(prismaService.datasource, 'create');
      await expect(
        service.create({
          name: 'x',
          description: null,
          type: 'sqlite',
          configuration: null,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(createSpy).not.toHaveBeenCalled();
    });
    it('create stores a STRING configuration as-is (frontend pre-encrypts)', async () => {
      const conf = encryptFrontendConfig({ db: '/tmp/any.db' });
      const createSpy = jest
        .spyOn(prismaService.datasource, 'create')
        .mockResolvedValue(mockDatasourceRow({ id: 5, configuration: conf }));
      await service.create({
        name: 'x',
        description: null,
        type: 'sqlite',
        configuration: conf,
      });
      expect(createSpy.mock.calls[0][0].data.configuration).toBe(conf);
    });

    it('create still encrypts a legacy OBJECT configuration (bridge for old controller)', async () => {
      jest
        .spyOn(prismaService.datasource, 'create')
        .mockResolvedValue(mockDatasourceRow({ id: 6 }));
      const createSpy = jest.spyOn(prismaService.datasource, 'create');
      await service.create({
        name: 'y',
        type: 'sqlite',
        configuration: { db: '/tmp/legacy.db' },
      });
      const stored = createSpy.mock.calls[0][0].data.configuration;
      expect(typeof stored).toBe('string');
      expect(stored).not.toBe('/tmp/legacy.db');
    });

    it('update stores a STRING configuration as-is when provided', async () => {
      const conf = encryptFrontendConfig({ db: '/tmp/new.db' });
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
      const updateSpy = jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      await service.update(1, { configuration: conf });
      expect(updateSpy.mock.calls[0][0].data.configuration).toBe(conf);
    });
  });

  // ─── Excel sheets share one schema: a sheet belongs to ONE datasource ──
  describe('create / update — Excel sheet binding', () => {
    const mine = 'excel_sales_0123456789';
    const taken = 'excel_orders_abcdef0123';
    const boundRow = (id: number, tableName: string) =>
      mockDatasourceRow({
        id,
        type: 'excel',
        configuration: encryptFrontendConfig({
          sheets: [{ tableName }],
        }),
      });

    it('rejects an Excel sheet name the importer did not generate', async () => {
      const createSpy = jest.spyOn(prismaService.datasource, 'create');
      await expect(
        service.create({
          name: 'x',
          type: 'excel',
          configuration: { sheets: [{ tableName: 'pg_tables' }] },
        }),
      ).rejects.toThrow(BadRequestException);
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('rejects a sheet already bound to another datasource (plaintext or encrypted)', async () => {
      jest
        .spyOn(prismaService.datasource, 'findMany')
        .mockResolvedValue([boundRow(7, taken)] as never);
      const createSpy = jest.spyOn(prismaService.datasource, 'create');
      await expect(
        service.create({
          name: 'x',
          type: 'excel',
          configuration: { sheets: [{ tableName: taken }] },
        }),
      ).rejects.toThrow(/#7/);
      await expect(
        service.create({
          name: 'x',
          type: 'excel',
          configuration: encryptFrontendConfig({
            sheets: [{ tableName: taken }],
          }),
        }),
      ).rejects.toThrow(BadRequestException);
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('accepts freshly imported sheet names and scopes the lookup to other Excel datasources', async () => {
      const findMany = jest
        .spyOn(prismaService.datasource, 'findMany')
        .mockResolvedValue([] as never);
      jest
        .spyOn(prismaService.datasource, 'create')
        .mockResolvedValue(mockDatasourceRow({ id: 8, type: 'excel' }));
      await service.create({
        name: 'x',
        type: 'excel',
        configuration: { sheets: [{ tableName: mine }] },
      });
      expect(findMany).toHaveBeenCalledWith({
        where: {
          type: { equals: 'excel', mode: 'insensitive' },
        },
        select: { id: true, configuration: true },
      });
    });

    it('update rejects a configuration claiming another sheet; its own sheets and a rebind to Excel are checked too', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ id: 3, type: 'excel' }));
      const findMany = jest
        .spyOn(prismaService.datasource, 'findMany')
        .mockResolvedValue([boundRow(7, taken)] as never);
      const upd = jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue(mockDatasourceRow({ id: 3, type: 'excel' }));
      await expect(
        service.update(3, {
          configuration: {
            sheets: [{ tableName: mine }, { tableName: taken }],
          },
        }),
      ).rejects.toThrow(/abcdef0123/);
      expect(findMany).toHaveBeenCalledWith({
        where: {
          type: { equals: 'excel', mode: 'insensitive' },
          id: { not: 3 },
        },
        select: { id: true, configuration: true },
      });
      // the datasource's own sheets stay allowed
      await service.update(3, {
        configuration: { sheets: [{ tableName: mine }] },
      });
      expect(upd).toHaveBeenCalledTimes(1);
    });

    it('a type switch to Excel validates the incoming configuration', async () => {
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ id: 3, type: 'pg' }));
      const upd = jest.spyOn(prismaService.datasource, 'update');
      await expect(
        service.update(3, {
          type: 'excel',
          configuration: { sheets: [{ tableName: 'public.User' }] },
        }),
      ).rejects.toThrow(BadRequestException);
      expect(upd).not.toHaveBeenCalled();
    });

    it('does not touch the lookup for a non-Excel datasource', async () => {
      const findMany = jest.spyOn(prismaService.datasource, 'findMany');
      jest
        .spyOn(prismaService.datasource, 'create')
        .mockResolvedValue(mockDatasourceRow({ id: 9 }));
      await service.create({
        name: 'x',
        type: 'sqlite',
        configuration: { db: '/tmp/a.db' },
      });
      expect(findMany).not.toHaveBeenCalled();
    });
  });

  describe('findByOid (embedded-app workspace picker)', () => {
    const rows = () => [
      mockDatasourceRow({ id: 7, configuration: 'cipher-a' }),
      mockDatasourceRow({ id: 8, configuration: 'cipher-b' }),
    ];

    it('hides connection configuration from a plain member of the target workspace', async () => {
      jest
        .spyOn(prismaService.userWs, 'findUnique')
        .mockResolvedValue({ uid: 2, oid: 3, weight: 0 } as never);
      jest
        .spyOn(prismaService.datasource, 'findMany')
        .mockResolvedValue(rows());
      const out = await service.findByOid(3, { id: 2, weight: 1 } as never);
      expect(out.map((r) => r.configuration)).toEqual([null, null]);
    });

    it('returns configuration to an admin of the target workspace', async () => {
      jest
        .spyOn(prismaService.userWs, 'findUnique')
        .mockResolvedValue({ uid: 2, oid: 3, weight: 1 } as never);
      jest
        .spyOn(prismaService.datasource, 'findMany')
        .mockResolvedValue(rows());
      const out = await service.findByOid(3, { id: 2, weight: 0 } as never);
      expect(out.map((r) => r.configuration)).toEqual(['cipher-a', 'cipher-b']);
    });

    it('returns configuration to the system admin', async () => {
      jest
        .spyOn(prismaService.datasource, 'findMany')
        .mockResolvedValue(rows());
      const out = await service.findByOid(3, { id: 1 } as never);
      expect(out.map((r) => r.configuration)).toEqual(['cipher-a', 'cipher-b']);
    });
  });

  describe('remove (Excel datasource)', () => {
    beforeEach(() => excelStoreMock.dropTables.mockReset());
    beforeEach(() => {
      // remove now deletes regression cases + the datasource in one
      // interactive transaction; run the callback against the same mocks.
      jest
        .spyOn(prismaService, '$transaction')
        .mockImplementation((async (fn: (tx: unknown) => Promise<unknown>) =>
          fn(prismaService)) as never);
      jest
        .spyOn(prismaService.regressionCase, 'deleteMany')
        .mockResolvedValue({ count: 0 });
    });

    it('drops the physical sheets AFTER the row delete commits', async () => {
      const order: string[] = [];
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          id: 5,
          type: 'excel',
          configuration: encryptFrontendConfig({
            sheets: [{ tableName: 'sheet_a' }],
          }),
          tables: [{ tableName: 'sheet_a' }],
        }),
      );
      jest.spyOn(prismaService.datasource, 'delete').mockImplementation((() => {
        order.push('delete');
        return Promise.resolve({});
      }) as never);
      excelStoreMock.dropTables.mockImplementation(() => {
        order.push('drop');
        return Promise.resolve();
      });
      await service.remove(5);
      expect(order).toEqual(['delete', 'drop']);
      expect(excelStoreMock.dropTables).toHaveBeenCalledWith(['sheet_a']);
    });

    it('still drops persisted sheet tables when the configuration is unreadable', async () => {
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          id: 5,
          type: 'excel',
          configuration: 'tampered-ciphertext',
          tables: [{ tableName: 'sheet_a' }, { tableName: 'sheet_b' }],
        }),
      );
      jest
        .spyOn(prismaService.datasource, 'delete')
        .mockResolvedValue({} as never);
      await service.remove(5);
      expect(excelStoreMock.dropTables).toHaveBeenCalledWith([
        'sheet_a',
        'sheet_b',
      ]);
    });

    it('keeps the datasource row when the delete fails (no tables dropped)', async () => {
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          id: 5,
          type: 'excel',
          configuration: null,
          tables: [{ tableName: 'sheet_a' }],
        }),
      );
      jest
        .spyOn(prismaService.datasource, 'delete')
        .mockRejectedValue(new Error('db down'));
      await expect(service.remove(5)).rejects.toThrow('db down');
      expect(excelStoreMock.dropTables).not.toHaveBeenCalled();
    });
  });

  describe('create / findAll / findOne / update — row lifecycle + embed hooks', () => {
    it('findAll returns the workspace datasources', async () => {
      const findMany = jest
        .spyOn(prismaService.datasource, 'findMany')
        .mockResolvedValue([mockDatasourceRow({ id: 3 })]);
      const rows = await service.findAll();
      expect(rows[0].id).toBe(3);
      // Lean include: counts only, never tables→fields (hot list path).
      expect(findMany).toHaveBeenCalledWith({
        where: { oid: 1 },
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { tables: true, chats: true } } },
      });
    });

    it('findOne 404s a datasource outside the workspace', async () => {
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(null);
      await expect(service.findOne(9)).rejects.toThrow('数据源 #9 不存在');
    });

    it('create syncs the incoming table selection immediately', async () => {
      const testDbPath = makeSqliteDb(
        'CREATE TABLE users (id INTEGER PRIMARY KEY)',
      );
      const conf = encryptFrontendConfig({ db: testDbPath });
      jest
        .spyOn(prismaService.datasource, 'create')
        .mockResolvedValue(mockDatasourceRow({ id: 7, configuration: conf }));
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({ configuration: conf }));
      spySyncDelegates(prismaService);

      await service.create({
        name: 'x',
        type: 'sqlite',
        configuration: conf,
        tables: [{ table_name: 'users', table_comment: '用户' }],
      });

      expect(prismaService.table.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          datasourceId: 7,
          tableName: 'users',
          tableComment: '用户',
          checked: true,
        }),
      });
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('create embeds name+description and upserts the vector', async () => {
      embeddingMock.available = true;
      embeddingMock.embed.mockResolvedValue([0.3, 0.4]);
      vectorMock.available = true;
      jest
        .spyOn(prismaService.datasource, 'create')
        .mockResolvedValue(
          mockDatasourceRow({ id: 5, name: 'shop', description: '门店' }),
        );
      const dsUpdate = jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue({} as never);

      await service.create({ name: 'shop', type: 'sqlite' });
      // flush the fire-and-forget embedDatasource
      await new Promise((r) => setImmediate(r));

      expect(dsUpdate).toHaveBeenCalledWith({
        where: { id: 5 },
        data: { embedding: [0.3, 0.4] },
      });
      expect(vectorMock.upsert).toHaveBeenCalledWith(
        'datasource',
        5,
        [0.3, 0.4],
      );
    });

    it('create survives an embed failure (fire-and-forget warn only)', async () => {
      embeddingMock.available = true;
      embeddingMock.embed.mockRejectedValue(new Error('embed down'));
      const created = jest
        .spyOn(prismaService.datasource, 'create')
        .mockResolvedValue(mockDatasourceRow({ id: 6, name: 'n' }));

      const row = await service.create({ name: 'n', type: 'sqlite' });
      await new Promise((r) => setImmediate(r));

      expect(row.id).toBe(6);
      expect(created).toHaveBeenCalledTimes(1);
    });

    it('update writes only provided fields; a rebind bumps the cache revision', async () => {
      queryCacheMock(app).bumpRevision.mockClear();
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
      const upd = jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue(mockDatasourceRow({}));

      // name only — no rebind, no cache bump
      await service.update(1, { name: 'n2' });
      expect(upd).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { name: 'n2' },
      });
      expect(queryCacheMock(app).bumpRevision).not.toHaveBeenCalled();

      // type change IS a rebind → revision bump
      await service.update(1, { type: 'mysql' });
      expect(upd).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { type: 'mysql' },
      });
      expect(queryCacheMock(app).bumpRevision).toHaveBeenCalledTimes(1);

      // status only — neither bump nor embed side effects
      queryCacheMock(app).bumpRevision.mockClear();
      await service.update(1, { status: 'error' });
      expect(upd).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { status: 'error' },
      });
      expect(queryCacheMock(app).bumpRevision).not.toHaveBeenCalled();
    });

    it('update survives an embed failure on a name/description change', async () => {
      embeddingMock.available = true;
      embeddingMock.embed.mockRejectedValue(new Error('embed down'));
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
      const upd = jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue(mockDatasourceRow({}));

      await expect(
        service.update(1, { description: 'd' }),
      ).resolves.toBeDefined();
      expect(upd).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { description: 'd' },
      });
      await new Promise((r) => setImmediate(r));
    });

    it('a failed cache-revision bump never fails the cold path', async () => {
      queryCacheMock(app).bumpRevision.mockRejectedValueOnce(
        new Error('cache down'),
      );
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(mockDatasourceRow({}));
      jest
        .spyOn(prismaService.datasource, 'update')
        .mockResolvedValue(mockDatasourceRow({}));

      await expect(service.update(1, { type: 'mysql' })).resolves.toBeDefined();
      await new Promise((r) => setImmediate(r)); // flush the warn
    });
  });

  describe('findByOid — guard arms', () => {
    it('rejects a non-positive / non-integer workspace id', async () => {
      await expect(service.findByOid(0, { id: 2 } as never)).rejects.toThrow(
        '无效的工作空间',
      );
      await expect(service.findByOid(1.5, { id: 2 } as never)).rejects.toThrow(
        '无效的工作空间',
      );
    });

    it('rejects a caller with no membership in the workspace', async () => {
      jest.spyOn(prismaService.userWs, 'findUnique').mockResolvedValue(null);
      await expect(service.findByOid(3, { id: 2 } as never)).rejects.toThrow(
        '无权访问该工作空间',
      );
    });
  });

  describe('connector passthrough (getVersion / previewTable / withConnection)', () => {
    let testDbPath: string;
    beforeEach(() => {
      testDbPath = makeSqliteDb(
        "CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO products (id, name) VALUES (1, 'apple')",
      );
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          configuration: encryptFrontendConfig({ db: testDbPath }),
        }),
      );
    });
    afterEach(() => {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    it('getVersion reports the engine version', async () => {
      await expect(service.getVersion(1)).resolves.toContain('SQLite');
    });

    it('previewTable returns columns + sampled rows', async () => {
      const out = await service.previewTable(1, 'products', 5);
      expect(out.columns).toEqual(['id', 'name']);
      expect(out.rows).toHaveLength(1);
    });

    it('withConnection runs the callback inside one connector session', async () => {
      const out = await service.withConnection(1, (c) => c.getVersion());
      expect(out).toContain('SQLite');
    });
  });

  describe('execSql (M7 funnel: limit clamp + SQL result cache)', () => {
    let testDbPath: string;
    beforeEach(() => {
      testDbPath = makeSqliteDb(
        'CREATE TABLE nums (id INTEGER PRIMARY KEY); INSERT INTO nums (id) VALUES (1),(2),(3),(4),(5)',
      );
    });
    afterEach(() => {
      if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    });

    function stubDs() {
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          configuration: encryptFrontendConfig({ db: testDbPath }),
          // the funnel validates against the datasource's CHECKED tables
          tables: [{ tableName: 'nums', checked: true }],
        }),
      );
    }
    function stubParams(rows: { name: string; value: unknown }[]) {
      jest
        .spyOn(prismaService.systemVariable, 'findMany')
        .mockResolvedValue(
          rows.map((r) => ({ type: 'parameter', ...r })) as never,
        );
    }

    it('refuses SQL that is not read-only or leaves the checked tables, before any connector runs', async () => {
      stubDs();
      stubParams([{ name: 'cache.enabled', value: false }]);
      const withConnector = jest.spyOn(factory, 'withConnector');
      for (const sql of [
        'SELECT id FROM secret', // table outside the datasource's checked set
        'DELETE FROM nums', // not read-only
        'WITH d AS (DELETE FROM nums RETURNING *) SELECT * FROM d', // DML in a CTE
        'SELECT * INTO nums_backup FROM nums', // creates a table
        'SELECT 1; DROP TABLE nums', // statement batch
      ]) {
        await expect(service.execSql(1, sql)).rejects.toMatchObject({
          status: 400,
        });
      }
      expect(withConnector).not.toHaveBeenCalled();
    });

    it('still runs read-only SQL on a datasource whose schema was never synced (no table metadata)', async () => {
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          configuration: encryptFrontendConfig({ db: testDbPath }),
          tables: [],
        }),
      );
      stubParams([{ name: 'cache.enabled', value: false }]);
      const withConnector = jest.spyOn(factory, 'withConnector');
      const out = await service.execSql(1, 'SELECT id FROM nums ORDER BY id');
      expect(out.rows).toHaveLength(5);
      // the read-only shape rules are NOT relaxed with the whitelist
      await expect(
        service.execSql(1, 'DELETE FROM nums'),
      ).rejects.toMatchObject({ status: 400 });
      expect(withConnector).toHaveBeenCalledTimes(1);
    });

    it('never exempts an Excel datasource: with no sheet metadata every table reference is refused', async () => {
      // Excel datasources query the APP database, where `public."User"` sits
      // next to the imported sheets.
      jest.spyOn(prismaService.datasource, 'findFirst').mockResolvedValue(
        mockDatasourceRow({
          type: 'excel',
          tables: [],
          configuration: encryptFrontendConfig({ db: 'app' }),
        }),
      );
      stubParams([{ name: 'cache.enabled', value: false }]);
      const withConnector = jest.spyOn(factory, 'withConnector');
      await expect(
        service.execSql(1, 'SELECT * FROM excel_store.mine a, public."User" u'),
      ).rejects.toMatchObject({ status: 400 });
      expect(withConnector).not.toHaveBeenCalled();
    });

    it('caps rows at quota.max_rows; a smaller caller limit wins, a larger is clamped', async () => {
      stubDs();
      stubParams([
        { name: 'quota.max_rows', value: 3 },
        { name: 'cache.enabled', value: false },
      ]);
      const sql = 'SELECT id FROM nums';

      const noLimit = await service.execSql(1, sql);
      expect(noLimit.columns).toEqual(['id']);
      expect(noLimit.rows).toHaveLength(3); // quota cap applies

      const smaller = await service.execSql(1, sql, 2);
      expect(smaller.rows).toHaveLength(2); // caller's smaller limit wins

      const larger = await service.execSql(1, sql, 50);
      expect(larger.rows).toHaveLength(3); // clamped back to the quota cap
    });

    it('marks the result truncated when the row cap is hit (flag + effective limit)', async () => {
      stubDs();
      stubParams([
        { name: 'quota.max_rows', value: 2 },
        { name: 'cache.enabled', value: false },
      ]);
      const capped = await service.execSql(1, 'SELECT id FROM nums');
      // Conservative: capped runs report "may be incomplete".
      expect(capped.truncated).toBe(true);
      expect(capped.limit).toBe(2);
    });

    it('marks the result clean when rows stay under the cap', async () => {
      stubDs();
      stubParams([
        { name: 'quota.max_rows', value: 100 },
        { name: 'cache.enabled', value: false },
      ]);
      const out = await service.execSql(1, 'SELECT id FROM nums');
      expect(out.truncated).toBe(false);
      expect(out.limit).toBe(100);
    });

    it('stores a miss under the hashed LIMIT-appended SQL and serves the hit', async () => {
      stubDs();
      stubParams([
        { name: 'quota.max_rows', value: 3 },
        { name: 'cache.enabled', value: true },
        { name: 'cache.ttl_seconds', value: 120 },
      ]);
      const qc = queryCacheMock(app);
      qc.currentRevision.mockResolvedValueOnce(7).mockResolvedValueOnce(7);
      qc.lookup.mockResolvedValueOnce(null); // first exec: miss
      const sql = 'SELECT id FROM nums';
      const finalSql = appendLimit(sql, 3);

      const first = await service.execSql(1, sql);
      expect(first.rows).toHaveLength(3);
      // keyed on sha256 of the LIMIT-appended effective SQL + revision/TTL
      expect(qc.store).toHaveBeenCalledWith(
        1,
        1,
        effectiveSqlHash(finalSql),
        finalSql,
        first,
        7,
        120,
      );

      const cached = { columns: ['id'], rows: [[9]] };
      qc.lookup.mockResolvedValueOnce(cached); // second exec: hit
      const second = await service.execSql(1, sql);
      expect(second).toBe(cached);
      expect(qc.store).toHaveBeenCalledTimes(1);
    });
  });

  describe('remove — non-excel datasource', () => {
    it('deletes regression cases + the row in one tx and drops no physical tables', async () => {
      excelStoreMock.dropTables.mockClear();
      queryCacheMock(app).bumpRevision.mockClear();
      jest
        .spyOn(prismaService, '$transaction')
        .mockImplementation((async (fn: (tx: unknown) => Promise<unknown>) =>
          fn(prismaService)) as never);
      jest
        .spyOn(prismaService.datasource, 'findFirst')
        .mockResolvedValue(
          mockDatasourceRow({ id: 5, oid: 1, type: 'sqlite' }),
        );
      const caseDelete = jest
        .spyOn(prismaService.regressionCase, 'deleteMany')
        .mockResolvedValue({ count: 0 });
      jest
        .spyOn(prismaService.datasource, 'delete')
        .mockResolvedValue({} as never);

      await service.remove(5);

      expect(caseDelete).toHaveBeenCalledWith({
        where: { oid: 1, datasourceId: 5 },
      });
      expect(excelStoreMock.dropTables).not.toHaveBeenCalled();
      expect(queryCacheMock(app).bumpRevision).toHaveBeenCalledWith(1);
    });
  });

  describe('workspace resolution (ALS)', () => {
    it('rejects with 401 when no request context is attached', async () => {
      const raw = app.get(DatasourceService);
      await expect(raw.findAll()).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });
});
