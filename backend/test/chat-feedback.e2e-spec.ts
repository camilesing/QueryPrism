// Chat feedback (e2e, item 19) — 👍 / 👎 on a chat record behind the JWT
// guard, scoped by workspace: a submit stores ONE row per (oid, recordId,
// uid) and a re-submit replaces the verdict (no second row), DELETE withdraws
// it, a record of another workspace is a 404 that writes nothing, an invalid
// rating is refused by the DTO and a missing token is a 401. The chat and its
// records are seeded directly (no LLM run is needed to vote).
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from './../src/database/prisma.service';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  type ApiEnvelope,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';
import {
  createChatRow,
  createTestUser,
  createTestWorkspace,
} from './helpers/factories';

interface FeedbackView {
  up: number;
  down: number;
  mine: { rating: 1 | -1; comment: string | null } | null;
}

describe('Chat feedback (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let adminToken: string;
  let wsB: number;
  let outsiderToken: string;
  let chatId: number;

  // Test-decoupling tier 3 reference: every resource the cases share is built
  // per test through the factories and removed afterwards, so the five cases
  // run in any order. Only the app and the seed admin survive across tests.
  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    adminToken = await login(app);
  });

  beforeEach(async () => {
    // Workspace B + a member bound only to it.
    wsB = await createTestWorkspace(app, adminToken, `e2e-fb-${Date.now()}`);
    outsiderToken = (
      await createTestUser(app, adminToken, { name: 'FB Outsider', oid: wsB })
    ).token;
    chatId = await createChatRow(prisma, {
      oid: SEED.defaultWorkspace.id,
      createBy: SEED.admin.id,
      title: 'feedback e2e',
    });
  });

  afterEach(async () => {
    await prisma.chat.deleteMany({ where: { id: chatId } });
    // best effort: the suite DB is reset on the next run anyway
    await request(app.getHttpServer())
      .delete(`/api/v1/system/workspace/${wsB}`)
      .set(TOKEN_HEADER, adminToken);
  });

  afterAll(async () => {
    await app.close();
  });

  async function newRecord(): Promise<number> {
    const r = await prisma.chatRecord.create({
      data: {
        chatId,
        oid: SEED.defaultWorkspace.id,
        createBy: SEED.admin.id,
        question: 'q',
      },
    });
    return r.id;
  }

  const post = (token: string, rid: number, body: unknown) =>
    request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/feedback`)
      .set(TOKEN_HEADER, token)
      .send(body);
  const get = (token: string, rid: number) =>
    request(app.getHttpServer())
      .get(`/api/v1/chat/record/${rid}/feedback`)
      .set(TOKEN_HEADER, token);
  const del = (token: string, rid: number) =>
    request(app.getHttpServer())
      .delete(`/api/v1/chat/record/${rid}/feedback`)
      .set(TOKEN_HEADER, token);
  const rows = (rid: number) =>
    prisma.chatFeedback.findMany({ where: { recordId: rid } });

  it('stores one row per user per record; a re-submit replaces the verdict; DELETE withdraws it', async () => {
    const rid = await newRecord();
    const up = await post(adminToken, rid, { rating: 1, comment: 'ignored' });
    expect(up.status).toBe(200);
    expect((up.body as ApiEnvelope<FeedbackView>).data).toEqual({
      up: 1,
      down: 0,
      mine: { rating: 1, comment: null },
    });
    expect(await rows(rid)).toHaveLength(1);

    const read = await get(adminToken, rid);
    expect((read.body as ApiEnvelope<FeedbackView>).data).toMatchObject({
      up: 1,
      mine: { rating: 1 },
    });

    // duplicate submit: still ONE row, the latest verdict and its comment win
    const down = await post(adminToken, rid, {
      rating: -1,
      comment: '  wrong number ',
    });
    expect(down.status).toBe(200);
    expect((down.body as ApiEnvelope<FeedbackView>).data).toEqual({
      up: 0,
      down: 1,
      mine: { rating: -1, comment: 'wrong number' },
    });
    const stored = await rows(rid);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ rating: -1, comment: 'wrong number' });

    const removed = await del(adminToken, rid);
    expect(removed.status).toBe(200);
    expect((removed.body as ApiEnvelope<FeedbackView>).data).toEqual({
      up: 0,
      down: 0,
      mine: null,
    });
    expect(await rows(rid)).toHaveLength(0);
  });

  it('a record of another workspace is a 404 that writes nothing', async () => {
    const rid = await newRecord();
    expect((await post(outsiderToken, rid, { rating: 1 })).status).toBe(404);
    expect((await get(outsiderToken, rid)).status).toBe(404);
    expect((await del(outsiderToken, rid)).status).toBe(404);
    expect(await rows(rid)).toHaveLength(0);
    // the owner is untouched by the outsider's attempts
    expect((await get(adminToken, rid)).status).toBe(200);
  });

  it('refuses a rating outside 1 / -1 and a request without a token', async () => {
    const rid = await newRecord();
    expect((await post(adminToken, rid, { rating: 0 })).status).toBe(400);
    expect((await post(adminToken, rid, { rating: 'up' })).status).toBe(400);
    expect(
      (await post(adminToken, rid, { rating: 1, comment: 'x'.repeat(501) }))
        .status,
    ).toBe(400);
    const anonymous = await request(app.getHttpServer())
      .post(`/api/v1/chat/record/${rid}/feedback`)
      .send({ rating: 1 });
    expect(anonymous.status).toBe(401);
    expect(await rows(rid)).toHaveLength(0);
  });

  it("the chat detail routes carry every record's view (one grouped query, no per-record GET)", async () => {
    const voted = await newRecord();
    const plain = await newRecord();
    expect((await post(adminToken, voted, { rating: 1 })).status).toBe(200);
    type Row = { id: number; feedback: FeedbackView | null };
    for (const path of [
      `/api/v1/chat/${chatId}`,
      `/api/v1/chat/${chatId}/with_data`,
    ]) {
      const res = await request(app.getHttpServer())
        .get(path)
        .set(TOKEN_HEADER, adminToken);
      expect(res.status).toBe(200);
      const records = (
        res.body as ApiEnvelope<{ records: Row[] }>
      ).data.records.filter((r) => r.id === voted || r.id === plain);
      expect(records).toHaveLength(2);
      const byId = new Map(records.map((r) => [r.id, r.feedback]));
      expect(byId.get(voted)).toEqual({
        up: 1,
        down: 0,
        mine: { rating: 1, comment: null },
      });
      // a record nobody voted on still has a view — the zero one
      expect(byId.get(plain)).toEqual({ up: 0, down: 0, mine: null });
    }
    // another workspace never learns the counts
    const outside = await request(app.getHttpServer())
      .get(`/api/v1/chat/${chatId}`)
      .set(TOKEN_HEADER, outsiderToken);
    expect(outside.status).toBe(404);
  });

  it('deleting the chat cascades its records and their feedback', async () => {
    const rid = await newRecord();
    expect((await post(adminToken, rid, { rating: 1 })).status).toBe(200);
    expect(await rows(rid)).toHaveLength(1);
    const tempId = await createChatRow(prisma, {
      oid: SEED.defaultWorkspace.id,
      createBy: SEED.admin.id,
      title: 'feedback cascade',
    });
    const r2 = await prisma.chatRecord.create({
      data: {
        chatId: tempId,
        oid: SEED.defaultWorkspace.id,
        createBy: SEED.admin.id,
        question: 'q2',
      },
    });
    expect(
      (await post(adminToken, r2.id, { rating: -1, comment: 'c' })).status,
    ).toBe(200);
    await prisma.chat.delete({ where: { id: tempId } });
    expect(await rows(r2.id)).toHaveLength(0);
    expect(await rows(rid)).toHaveLength(1);
  });
});
