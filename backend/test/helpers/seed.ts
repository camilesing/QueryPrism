// Seed facts shared by prisma/seed.ts and the e2e suite — the ONE place the
// seeded admin, default workspace and default datasource are named. The seed
// script consumes these values, so renaming the admin account or the default
// datasource here is the only change needed; specs reference them instead of
// repeating 'admin' / datasourceId 1 / oid 1.
//
// Known limitation: the ids hold on a FRESH database (prisma migrate reset →
// seed): the seed upserts with autoincrement and never pins them.
export const SEED = {
  admin: {
    id: 1,
    account: 'admin',
    password: 'admin',
    name: 'admin',
    email: 'admin@queryprism.local',
    language: 'zh-CN',
  },
  defaultWorkspace: {
    id: 1,
    name: 'default',
    description: '默认工作空间',
  },
  defaultDatasource: {
    id: 1,
    name: '默认数据源',
    description: '指向演示用 SQLite 文件的示例数据源',
    type: 'sqlite',
    // AES-encrypted by the seed with the frontend's key (Phase 10 §95)
    configuration: { db: './database/dev.db' },
  },
} as const;
