// DatasourceService unit-test harness, shared by the four datasource.service*
// spec files (row lifecycle / schema sync / metadata / relation + recall).
// Unlike the chat harness this boots a REAL Nest TestingModule with the real
// DatasourceService, PrismaService and DbConnectorFactory: only the lifecycle
// calls ($connect / $disconnect) are stubbed, every delegate is spied per
// test, and the integration cases run against throwaway better-sqlite3 files.
//
// Known limitation: the PrismaService is the real client with jest.spyOn per
// delegate (restored by resetDatasourceMocks in afterEach) — nothing
// validates a call against the Prisma schema.
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import Database from 'better-sqlite3';
import { DatasourceService } from '../datasource/datasource.service';
import { PrismaService } from '../database/prisma.service';
import { DbConnectorFactory } from '../datasource/db-connector/db-connector.factory';
import { ExcelStoreService } from '../datasource/excel-store.service';
import { EmbeddingService } from '../embedding/embedding.service';
import { VectorService } from '../vector/vector.service';
import { QueryCacheService } from '../quota/query-cache.service';
import { runAllInContext } from './request-context';
import { configFrom } from './config-mock';
import { aDatasourceRow } from './fixtures/rows';

export const AES_KEY = 'test-aes-key';

/**
 * The suite's default datasource row — a stored sqlite datasource with no
 * configuration — on top of the shared row shape from fixtures/rows.ts.
 * `as never` satisfies mockResolvedValue without hand-typing every Prisma
 * JSON field; extra keys (oid, embedding, tables) pass through like before.
 */
export function mockDatasourceRow(overrides: Record<string, unknown> = {}) {
  return {
    ...aDatasourceRow(),
    id: 1,
    name: 't',
    description: null,
    type: 'sqlite',
    configuration: null,
    ...overrides,
  } as never;
}

// Embedding/vector mocks with settable `available` so the recallTables tests
// can flip them on; the default (false) keeps the fire-and-forget embed hooks
// in create/update/syncTables as no-ops.
export const embeddingMock = {
  available: false,
  embed: jest.fn(),
  embedBatch: jest.fn(),
};
export const vectorMock = {
  available: false,
  search: jest.fn(),
  upsert: jest.fn(),
  remove: jest.fn(),
  clear: jest.fn(),
};
export const excelStoreMock = { dropTables: jest.fn(), receive: jest.fn() };

export interface DatasourceModuleHarness {
  app: INestApplication;
  service: DatasourceService;
  prismaService: PrismaService;
  factory: DbConnectorFactory;
}

/** Boot the real module once per spec file (call from beforeAll). */
export async function bootstrapDatasourceModule(): Promise<DatasourceModuleHarness> {
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      DatasourceService,
      PrismaService,
      DbConnectorFactory,
      {
        provide: ConfigService,
        useValue: configFrom({ 'aes.key': AES_KEY, 'chat.limitRows': 1000 }),
      },
      // Embedding/vector disabled in the datasource suite — the fire-and-
      // forget embed hooks must no-op (early-return on available:false)
      // so they don't touch the real prisma or pgvector.
      { provide: EmbeddingService, useValue: embeddingMock },
      { provide: VectorService, useValue: vectorMock },
      { provide: ExcelStoreService, useValue: excelStoreMock },
      // M7: the execSql funnel's query cache — off by default; the lookup
      // stub returns a miss so every exec goes through the connector.
      {
        provide: QueryCacheService,
        useValue: {
          currentRevision: jest.fn().mockResolvedValue(0),
          bumpRevision: jest.fn().mockResolvedValue(undefined),
          lookup: jest.fn().mockResolvedValue(null),
          store: jest.fn().mockResolvedValue(undefined),
        },
      },
    ],
  }).compile();

  // The suite mocks every Prisma delegate call; only connect/disconnect need
  // stubbing so the unit suite does not require a live PostgreSQL instance.
  const prismaService = module.get(PrismaService);
  const lifecycle = prismaService as unknown as {
    $connect: jest.Mock;
    $disconnect: jest.Mock;
  };
  lifecycle.$connect = jest.fn().mockResolvedValue(undefined);
  lifecycle.$disconnect = jest.fn().mockResolvedValue(undefined);

  const app = module.createNestApplication();
  await app.init();
  lastPrisma = prismaService;
  spyDatasourceTransaction(prismaService);

  // Every datasource entry point resolves the current workspace from ALS;
  // the shared Proxy runs each method inside the uid-1 'admin' context
  // (Jest does not preserve an `enterWith` store across beforeEach/test).
  const service = runAllInContext(module.get(DatasourceService), {
    id: 1,
    account: 'admin',
    oid: 1,
    language: 'zh-CN',
  });
  return {
    app,
    service,
    prismaService: module.get(PrismaService),
    factory: module.get(DbConnectorFactory),
  };
}

/** Interactive transactions run the callback against the SAME mocked client
 *  (the real $transaction would need a database). Call it after every
 *  restoreAllMocks so each test starts with the spy in place. */
export function spyDatasourceTransaction(prismaService: PrismaService): void {
  jest.spyOn(prismaService, '$transaction').mockImplementation((arg) => {
    if (typeof arg === 'function') {
      return (arg as (client: unknown) => unknown)(prismaService);
    }
    return Promise.all(arg as Promise<unknown>[]);
  }) as never;
}

/** The client of the last bootstrapped module — resetDatasourceMocks re-spies
 *  its $transaction after jest.restoreAllMocks(). */
let lastPrisma: PrismaService | null = null;
/** afterEach: restore the per-test spies and the embedding/vector flags so
 *  the default no-op behaviour holds for the next test. */
export function resetDatasourceMocks(): void {
  jest.restoreAllMocks();
  if (lastPrisma) spyDatasourceTransaction(lastPrisma);
  embeddingMock.available = false;
  vectorMock.available = false;
  embeddingMock.embed.mockReset();
  vectorMock.search.mockReset();
}

/** Fresh throwaway SQLite file with the given DDL executed. */
export function makeSqliteDb(ddl: string): string {
  const path = `/tmp/test-ds-extra-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}.db`;
  const db = new Database(path);
  db.exec(ddl);
  db.close();
  return path;
}

/** The M7 query-cache provider mock (shared jest.fn object, never reset). */
export function queryCacheMock(app: INestApplication) {
  return app.get<QueryCacheService>(QueryCacheService) as unknown as {
    currentRevision: jest.Mock;
    bumpRevision: jest.Mock;
    lookup: jest.Mock;
    store: jest.Mock;
  };
}

/** Stub every Table/Field delegate a sync flow touches. */
export function spySyncDelegates(prismaService: PrismaService) {
  jest.spyOn(prismaService.table, 'findFirst').mockResolvedValue(null);
  jest
    .spyOn(prismaService.table, 'create')
    .mockResolvedValue({ id: 1 } as never);
  jest.spyOn(prismaService.table, 'findMany').mockResolvedValue([] as never);
  jest.spyOn(prismaService.table, 'deleteMany').mockResolvedValue({ count: 0 });
  jest.spyOn(prismaService.field, 'findMany').mockResolvedValue([] as never);
  jest.spyOn(prismaService.field, 'deleteMany').mockResolvedValue({ count: 0 });
  jest
    .spyOn(prismaService.field, 'create')
    .mockResolvedValue({ id: 1 } as never);
  jest.spyOn(prismaService.field, 'update').mockResolvedValue({} as never);
  jest.spyOn(prismaService.datasource, 'update').mockResolvedValue({} as never);
}
