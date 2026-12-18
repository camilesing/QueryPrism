// Resource factories for the e2e suite: create a member, a datasource or a
// chat through the REAL routes, so a case that acts as a non-admin no longer
// hand-rolls POST /user + login + uid lookup. Every factory asserts the route
// status, so a broken creation fails at the factory instead of downstream.
//
// Convention (test-decoupling tier 3): a NEW e2e spec builds its resources in
// beforeEach through these factories and removes them in afterEach, so no
// test depends on the order maxWorkers: 1 imposes; existing specs migrate when
// touched (test-decoupling reference: chat-feedback.e2e-spec.ts).
//
// Verify independence with a shuffled run — a spec that only passes in
// declaration order still has an order dependency (a shared `let`, a fixture
// one case deletes, count-based assertions):
//   npx jest --config ./test/jest-e2e.json --runInBand --randomize [--seed=N]
//
// Known remaining order-dependent specs (2026-12, migrate when touched):
//   attribution-governance, governance-global, semantic-meta, quota,
//   semantic-collect-enum, table-relation, system-variable, appearance.
//
// Known limitations:
//   - createTestUser posts as the system admin (POST /user is AdminGuard-ed)
//     and resolves the uid through Prisma.
//   - Nothing here cleans up — specs still own their afterEach.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { encryptFrontendConfig } from '../../src/datasource/frontend-config-crypto';
import { PrismaService } from '../../src/database/prisma.service';
import type { ConnectionConfig } from '../../src/datasource/db-connector/db-connector.interface';
import {
  API_PREFIX,
  TOKEN_HEADER,
  type ApiEnvelope,
  login,
  uniqueName,
} from './e2e-app';
import { SEED } from './seed';

/** Password every factory-made user gets (passes the DTO's complexity rules). */
export const TEST_PASSWORD = 'Init1234!';

export interface TestUser {
  account: string;
  password: string;
  name: string;
  email: string;
  uid: number;
  oid: number;
  /** JWT for the new user — '' when created with `login: false`. */
  token: string;
}

export interface CreateTestUserOptions {
  /** Display name; defaults to 'E2E Member'. */
  name?: string;
  /** Account; defaults to a run-unique e2e_member_*. */
  account?: string;
  /** Workspace to join; defaults to the seed default workspace. */
  oid?: number;
  /** Log the user in after creating (default true) to fill `.token`. */
  login?: boolean;
}

/** POST /user as the system admin, resolve the uid, and log in. */
export async function createTestUser(
  app: INestApplication<App>,
  adminToken: string,
  options: CreateTestUserOptions = {},
): Promise<TestUser> {
  const oid = options.oid ?? SEED.defaultWorkspace.id;
  const account = options.account ?? uniqueName('e2e_member');
  const name = options.name ?? 'E2E Member';
  const email = `${account}@e2e.test`;
  const res = await request(app.getHttpServer())
    .post(`/${API_PREFIX}/user`)
    .set(TOKEN_HEADER, adminToken)
    .send({
      account,
      password: TEST_PASSWORD,
      email,
      name,
      oid,
      oid_list: [oid],
      status: 1,
    });
  expect(res.status).toBe(200);
  const uid = (
    await app
      .get(PrismaService)
      .user.findUniqueOrThrow({ where: { account }, select: { id: true } })
  ).id;
  const token =
    options.login === false ? '' : await login(app, account, TEST_PASSWORD);
  return { account, password: TEST_PASSWORD, name, email, uid, oid, token };
}

export interface CreateDatasourceOptions {
  /** Name; defaults to a run-unique e2e_ds_*. */
  name?: string;
  description?: string;
  /** Engine type; defaults to 'sqlite'. */
  type?: string;
  /** Plain connection config — encrypted here the way the frontend does.
   *  Defaults to the bundled demo SQLite file (same target as the seed). */
  configuration?: ConnectionConfig;
}

/** POST /datasource/add as `token`; returns the new datasource id. */
export async function createDatasource(
  app: INestApplication<App>,
  token: string,
  options: CreateDatasourceOptions = {},
): Promise<number> {
  const res = await request(app.getHttpServer())
    .post(`/${API_PREFIX}/datasource/add`)
    .set(TOKEN_HEADER, token)
    .send({
      name: options.name ?? uniqueName('e2e_ds'),
      description: options.description,
      type: options.type ?? 'sqlite',
      configuration: encryptFrontendConfig(
        options.configuration ?? { db: './database/dev.db' },
      ),
    });
  expect(res.status).toBe(200);
  return (res.body as ApiEnvelope<{ id: number }>).data.id;
}

/** POST /system/workspace as the system admin; returns the new workspace id. */
export async function createTestWorkspace(
  app: INestApplication<App>,
  adminToken: string,
  name: string = uniqueName('e2e_ws'),
): Promise<number> {
  const res = await request(app.getHttpServer())
    .post(`/${API_PREFIX}/system/workspace`)
    .set(TOKEN_HEADER, adminToken)
    .send({ name });
  expect(res.status).toBe(200);
  return (res.body as ApiEnvelope<{ id: number }>).data.id;
}

/**
 * Insert a chat row directly (fixture only — no route, no LLM side effects
 * such as the guess-question warmer that POST /chat/start triggers).
 */
export async function createChatRow(
  prisma: PrismaService,
  data: { oid: number; createBy: number; title: string },
): Promise<number> {
  return (
    await prisma.chat.create({
      data: { oid: data.oid, createBy: data.createBy, title: data.title },
      select: { id: true },
    })
  ).id;
}

/** POST /chat/start as `token`, bound to a datasource; returns the chat id. */
export async function createChat(
  app: INestApplication<App>,
  token: string,
  datasourceId: number = SEED.defaultDatasource.id,
): Promise<number> {
  const res = await request(app.getHttpServer())
    .post(`/${API_PREFIX}/chat/start`)
    .set(TOKEN_HEADER, token)
    .send({ datasource: datasourceId });
  expect(res.status).toBe(200);
  return (res.body as ApiEnvelope<{ id: number }>).data.id;
}
