// Shared e2e harness. Boots the real AppModule the same way the per-spec
// boilerplate did (createNestApplication + 'api/v1' prefix + init) and logs
// in through the HTTP route, so specs stop re-declaring TOKEN_HEADER /
// ApiEnvelope / login() in every file.
//
// Known limitations:
//   - One app per describe (beforeAll) means the tests inside a describe
//     share state; specs still own their cleanup and ordering.
//   - bootstrapApp() applies none of main.ts's global pipes/filters — exactly
//     like the boilerplate it replaces. Specs that override providers keep
//     their own Test.createTestingModule(...) and only reuse login/constants.
import { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../../src/app.module';
import { SEED } from './seed';
import { useBodyParsers } from '../../src/common/body-parser';

export const API_PREFIX = 'api/v1';
export const TOKEN_HEADER = 'X-QUERYPRISM-TOKEN';

/** Standard success envelope ({ success, code, msg, data }). */
export interface ApiEnvelope<T = unknown> {
  success: boolean;
  code: number;
  msg: string;
  data: T;
}

export async function bootstrapApp(): Promise<INestApplication<App>> {
  const moduleFixture: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  // Same body parsers as main.ts (Nest's own are switched off): their
  // failures must surface as translated 4xx in e2e too (MCPR-03).
  const app = moduleFixture.createNestApplication({ bodyParser: false });
  useBodyParsers(app);
  app.setGlobalPrefix(API_PREFIX);
  await app.init();
  return app;
}

/** POST /login/access-token and return the JWT; asserts a 200 first. */
export async function login(
  app: INestApplication<App>,
  username: string = SEED.admin.account,
  password: string = SEED.admin.password,
): Promise<string> {
  const res = await request(app.getHttpServer())
    .post(`/${API_PREFIX}/login/access-token`)
    .send({ username, password });
  expect(res.status).toBe(200); // assert login success
  return (res.body as ApiEnvelope<{ access_token: string }>).data.access_token;
}

export function adminToken(app: INestApplication<App>): Promise<string> {
  return login(app);
}

let counter = 0;

/** Run-unique name: timestamp plus a per-process counter, so two calls in
 *  the same millisecond never collide (plain Date.now() suffixes did). */
export function uniqueName(prefix: string): string {
  return `${prefix}_${Date.now()}_${++counter}`;
}

/** JSON-decode every `data:<json>\n\n` frame of an SSE body (skips
 *  non-JSON frames such as comment heartbeats). */
export function parseSse(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const frame of text.split('\n\n')) {
    if (!frame.startsWith('data:')) continue;
    try {
      out.push(
        JSON.parse(frame.slice('data:'.length)) as Record<string, unknown>,
      );
    } catch {
      // non-JSON frame — skip
    }
  }
  return out;
}

/** Record id carried by the first `id` SSE frame. */
export function recordIdFromSse(text: string): number {
  for (const ev of parseSse(text)) {
    if (ev.type === 'id' && typeof ev.id === 'number') return ev.id;
  }
  throw new Error('recordId not found in SSE stream');
}
