// Jest global setup for the e2e suite.
//
// Resets the derived `_test` PostgreSQL database (creates it when missing,
// drops the schema, reapplies migrations, runs the seed) exactly once per
// run. The `_test` suffix guard in test-db-url.ts prevents this from ever
// touching a development/production DB.
import { execFileSync } from 'child_process';
import * as path from 'path';
import { Client } from 'pg';
import { applyTestDatabaseUrl, backendRoot } from './test-db-url';

export default async function globalSetup(): Promise<void> {
  const databaseUrl = applyTestDatabaseUrl();

  console.log(
    `[e2e] resetting test database: ${databaseUrl.replace(/:[^:@/]+@/, ':***@')}`,
  );

  await ensureTestDatabase(databaseUrl);

  // vector_store / excel_store are intentionally outside Prisma's managed
  // schemas, so reset them explicitly before migrations recreate them. This
  // guarantees no stale vectors or imported Excel tables leak between runs.
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS vector_store CASCADE');
    await client.query('DROP SCHEMA IF EXISTS excel_store CASCADE');
  } finally {
    await client.end();
  }

  const prismaBin = path.join(
    backendRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'prisma.cmd' : 'prisma',
  );

  execFileSync(prismaBin, ['migrate', 'reset', '--force'], {
    cwd: backendRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  });
}

// docker/initdb creates the `_test` database on a compose stack, but a bare
// service container (CI) only has POSTGRES_DB. Create it on demand through
// the `postgres` maintenance database, so the suite needs nothing beyond the
// server behind DATABASE_URL. The name comes from testDatabaseUrl(), which
// has already confined it to a `_test` suffix.
async function ensureTestDatabase(databaseUrl: string): Promise<void> {
  const database = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  const maintenanceUrl = new URL(databaseUrl);
  maintenanceUrl.pathname = '/postgres';

  const client = new Client({ connectionString: maintenanceUrl.toString() });
  await client.connect();
  try {
    const { rows } = await client.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [database],
    );
    if (rows.length === 0) {
      console.log(`[e2e] creating missing test database: ${database}`);
      await client.query(`CREATE DATABASE "${database.replace(/"/g, '""')}"`);
    }
  } finally {
    await client.end();
  }
}
