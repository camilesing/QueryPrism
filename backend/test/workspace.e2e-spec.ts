// workspace e2e — Phase 10 §45/§82/§101 cycle 3. Covers the 11
// /system/workspace routes (5 workspace CRUD + 6 uws) + 401 guard + 404/400
// error cases. The uws routes are polymorphic by `oid` presence (§101 contract
// map): with oid → workspace-scoped; without oid → system-wide (default ws=1
// for create, remove-all-bindings for delete).
//
// Order-independence: the lifecycle cases each create their own workspace
// and the uws mutation cases act on a dedicated member + workspace (never on
// the seed admin, whose bindings other spec files rely on); afterEach
// removes whatever a case left behind.
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from '../src/database/prisma.service';
import {
  TOKEN_HEADER,
  bootstrapApp,
  login,
  uniqueName,
  type ApiEnvelope,
} from './helpers/e2e-app';
import { SEED } from './helpers/seed';
import { createTestUser } from './helpers/factories';

interface WorkspaceSnake {
  id: number;
  name: string;
  description: string | null;
  create_time: string;
  member_count?: number;
}

interface UwsItemSnake {
  id: number; // user id (frontend uses row.id as uid in uwsDelete)
  name: string;
  account: string;
  status: number;
  email: string | null;
  weight: number;
  create_time: string;
}

interface UserSnake {
  id: number;
  name: string;
  account: string;
  status: number;
  email: string | null;
  create_time: string;
}

describe('Workspace (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let token: string;
  let adminUid: number;
  let defaultWsOid: number;
  const createdWsIds: number[] = [];
  const createdUserIds: number[] = [];

  const api = () => request(app.getHttpServer());
  const uwsPager = async (oid?: number) =>
    (
      (
        await api()
          .get(
            `/api/v1/system/workspace/uws/pager/1/1000${oid ? `?oid=${oid}` : ''}`,
          )
          .set(TOKEN_HEADER, token)
      ).body as ApiEnvelope<{ items: UwsItemSnake[]; total: number }>
    ).data;
  const weightOf = async (uid: number, oid?: number) =>
    (await uwsPager(oid)).items.find((u) => u.id === uid)?.weight;

  /** POST /system/workspace (the route under test); tracks the id. */
  async function createWs(name = uniqueName('e2e-ws')): Promise<number> {
    const res = await api()
      .post('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token)
      .send({ name });
    expect(res.status).toBe(200);
    const id = (res.body as ApiEnvelope<WorkspaceSnake>).data.id;
    createdWsIds.push(id);
    return id;
  }
  /** A member whose only binding is `oid` (defaults to a fresh workspace). */
  async function createMember(oid?: number) {
    const user = await createTestUser(app, token, {
      oid: oid ?? (await createWs()),
    });
    createdUserIds.push(user.uid);
    return user;
  }

  beforeAll(async () => {
    app = await bootstrapApp();
    prisma = app.get(PrismaService);
    token = await login(app);

    // Derive the admin's uid + default workspace oid from /user/info.
    const info = await api().get('/api/v1/user/info').set(TOKEN_HEADER, token);
    const infoData = (
      info.body as ApiEnvelope<{
        id: number;
        oid: number;
      }>
    ).data;
    adminUid = infoData.id;
    defaultWsOid = infoData.oid;
  });

  afterEach(async () => {
    // users first (UserWs cascades), then the workspaces of this case
    if (createdUserIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    createdUserIds.length = 0;
    for (const id of createdWsIds) {
      // best effort: archive (if still active) then hard-delete through the
      // routes; a case that already deleted its workspace is a no-op here
      await api()
        .delete(`/api/v1/system/workspace/${id}`)
        .set(TOKEN_HEADER, token);
      await api()
        .delete(`/api/v1/system/workspace/${id}/permanent`)
        .set(TOKEN_HEADER, token);
    }
    createdWsIds.length = 0;
  });

  afterAll(async () => {
    await app.close();
  });

  // ─── 401 guard (JwtAuthGuard, §90) ─────────────────────────────────────

  it('rejects unauthenticated workspace access with 401', async () => {
    const res = await request(app.getHttpServer()).get(
      '/api/v1/system/workspace',
    );
    expect(res.status).toBe(401);
  });

  // ─── workspace CRUD (routes 1-5) ───────────────────────────────────────

  it('GET /system/workspace returns a snake_case array', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<WorkspaceSnake[]>).data;
    expect(Array.isArray(data)).toBe(true);
    expect(data.some((w) => w.id === defaultWsOid)).toBe(true);
    const ws = data.find((w) => w.id === defaultWsOid)!;
    expect(ws).toHaveProperty('name');
    expect(ws).toHaveProperty('description');
    expect(ws).toHaveProperty('create_time');
    // member_count is optional (harmless extra); verify it's a number when present.
    if (ws.member_count !== undefined) {
      expect(typeof ws.member_count).toBe('number');
    }
  });

  it('GET /system/workspace/:id returns a single snake_case workspace', async () => {
    const res = await request(app.getHttpServer())
      .get(`/api/v1/system/workspace/${defaultWsOid}`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const ws = (res.body as ApiEnvelope<WorkspaceSnake>).data;
    expect(ws.id).toBe(defaultWsOid);
    expect(ws).toHaveProperty('name');
    expect(ws).toHaveProperty('create_time');
  });

  it('GET /system/workspace/:id 404s for an unknown id', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/system/workspace/999999')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(404);
  });

  it('POST /system/workspace creates (body carries id="" — ignored) + re-GET', async () => {
    const name = uniqueName('e2e-test-ws');
    const res = await api()
      .post('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token)
      .send({ name, id: '' }); // frontend sends id='' on create
    expect(res.status).toBe(200);
    const ws = (res.body as ApiEnvelope<WorkspaceSnake>).data;
    expect(ws.name).toBe(name);
    expect(ws).toHaveProperty('create_time');
    createdWsIds.push(ws.id);
    // Verify it appears in the list.
    const listRes = await api()
      .get('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token);
    const list = (listRes.body as ApiEnvelope<WorkspaceSnake[]>).data;
    expect(list.some((w) => w.id === ws.id)).toBe(true);
  });

  it('PUT /system/workspace updates by body-id + re-GET confirms', async () => {
    const id = await createWs();
    const res = await api()
      .put('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token)
      .send({ name: 'e2e-test-ws-renamed', id });
    expect(res.status).toBe(200);
    const ws = (res.body as ApiEnvelope<WorkspaceSnake>).data;
    expect(ws.id).toBe(id);
    expect(ws.name).toBe('e2e-test-ws-renamed');
    const get = await api()
      .get(`/api/v1/system/workspace/${id}`)
      .set(TOKEN_HEADER, token);
    expect((get.body as ApiEnvelope<WorkspaceSnake>).data.name).toBe(
      'e2e-test-ws-renamed',
    );
  });

  it('PUT /system/workspace 400s when id is missing', async () => {
    const res = await request(app.getHttpServer())
      .put('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token)
      .send({ name: 'no-id' });
    expect(res.status).toBe(400);
  });

  it('DELETE /system/workspace/:id archives the workspace (soft delete)', async () => {
    const id = await createWs();
    const res = await api()
      .delete(`/api/v1/system/workspace/${id}`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // Archived workspaces disappear from the active list...
    const listRes = await api()
      .get('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token);
    const list = (listRes.body as ApiEnvelope<WorkspaceSnake[]>).data;
    expect(list.some((w) => w.id === id)).toBe(false);
    // ...but remain visible in the admin-only archive.
    const archiveRes = await api()
      .get('/api/v1/system/workspace/archived')
      .set(TOKEN_HEADER, token);
    const archived = (archiveRes.body as ApiEnvelope<WorkspaceSnake[]>).data;
    const row = archived.find((w) => w.id === id)!;
    expect(row).toBeDefined();
    expect(row.archived_at).not.toBeNull();
  });

  it('PUT /system/workspace/:id/restore brings an archived workspace back', async () => {
    const id = await createWs();
    // archive it first — the case does not depend on the archive case
    await api()
      .delete(`/api/v1/system/workspace/${id}`)
      .set(TOKEN_HEADER, token)
      .expect(200);
    const res = await api()
      .put(`/api/v1/system/workspace/${id}/restore`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const listRes = await api()
      .get('/api/v1/system/workspace')
      .set(TOKEN_HEADER, token);
    const list = (listRes.body as ApiEnvelope<WorkspaceSnake[]>).data;
    expect(list.some((w) => w.id === id)).toBe(true);
  });

  it('DELETE /system/workspace/:id/permanent hard-deletes only AFTER archiving', async () => {
    const id = await createWs();
    // Not archived yet → 400 (two-step safety).
    const early = await api()
      .delete(`/api/v1/system/workspace/${id}/permanent`)
      .set(TOKEN_HEADER, token);
    expect(early.status).toBe(400);

    await api()
      .delete(`/api/v1/system/workspace/${id}`)
      .set(TOKEN_HEADER, token)
      .expect(200);
    const res = await api()
      .delete(`/api/v1/system/workspace/${id}/permanent`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    // Gone from both lists and by-id lookup.
    const archiveRes = await api()
      .get('/api/v1/system/workspace/archived')
      .set(TOKEN_HEADER, token);
    const archived = (archiveRes.body as ApiEnvelope<WorkspaceSnake[]>).data;
    expect(archived.some((w) => w.id === id)).toBe(false);
    await api()
      .get(`/api/v1/system/workspace/${id}`)
      .set(TOKEN_HEADER, token)
      .expect(404);
  });

  it('DELETE /system/workspace/1 rejects the default workspace', async () => {
    const res = await request(app.getHttpServer())
      .delete('/api/v1/system/workspace/1')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(400);
  });

  // ─── uws pager (route 6 — polymorphic by oid) ──────────────────────────

  it('GET /system/workspace/uws/pager/:n/:s?oid=1 returns {items,total} of users in workspace 1', async () => {
    const res = await request(app.getHttpServer())
      .get(`/api/v1/system/workspace/uws/pager/1/1000?oid=${defaultWsOid}`)
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const data = (
      res.body as ApiEnvelope<{
        items: UwsItemSnake[];
        total: number;
      }>
    ).data;
    expect(Array.isArray(data.items)).toBe(true);
    expect(typeof data.total).toBe('number');
    // Admin is bound to default ws (seed); should appear.
    expect(data.items.some((u) => u.id === adminUid)).toBe(true);
    const admin = data.items.find((u) => u.id === adminUid)!;
    expect(admin).toHaveProperty('name');
    expect(admin).toHaveProperty('account');
    expect(admin).toHaveProperty('status');
    expect(admin).toHaveProperty('email');
    expect(admin).toHaveProperty('weight');
    expect(admin).toHaveProperty('create_time');
  });

  it('GET /system/workspace/uws/pager?oid&keyword=email filters members by email', async () => {
    const res = await request(app.getHttpServer())
      .get(
        `/api/v1/system/workspace/uws/pager/1/1000?oid=${defaultWsOid}&keyword=admin%40queryprism.local`,
      )
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const data = (
      res.body as ApiEnvelope<{
        items: UwsItemSnake[];
        total: number;
      }>
    ).data;
    // The member-search placeholder advertises email search — it must match.
    expect(data.items.some((u) => u.id === adminUid)).toBe(true);
  });

  it('GET /system/workspace/uws/pager/:n/:s (no oid) returns all users with ≥1 binding', async () => {
    // pageSize=1000 mirrors SelectPermission.vue:161's real usage; the dev.db
    // may carry imported test users from user.e2e, so a small page would push
    // admin (oldest) off page 1. The contract assertion is "admin (who has
    // ≥1 binding per seed) appears somewhere in the full list."
    const res = await request(app.getHttpServer())
      .get('/api/v1/system/workspace/uws/pager/1/1000')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const data = (
      res.body as ApiEnvelope<{
        items: UwsItemSnake[];
        total: number;
      }>
    ).data;
    expect(Array.isArray(data.items)).toBe(true);
    expect(typeof data.total).toBe('number');
    expect(data.total).toBeGreaterThan(0);
    // Admin has ≥1 binding (seed); should appear in the full list.
    expect(data.items.some((u) => u.id === adminUid)).toBe(true);
  });

  // ─── uws option (routes 7 + 8 — add-member candidate lookups) ──────────

  it('GET /system/workspace/uws/option/pager/:n/:s?oid=1 returns users NOT in workspace 1', async () => {
    const res = await request(app.getHttpServer())
      .get(
        `/api/v1/system/workspace/uws/option/pager/1/1000?oid=${defaultWsOid}`,
      )
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const data = (
      res.body as ApiEnvelope<{
        items: UserSnake[];
        total: number;
      }>
    ).data;
    expect(Array.isArray(data.items)).toBe(true);
    expect(typeof data.total).toBe('number');
    // Admin IS bound to ws 1 → must NOT appear in the add-candidate list.
    expect(data.items.some((u) => u.id === adminUid)).toBe(false);
  });

  it('GET /system/workspace/uws/option?keyword=admin resolves the admin user', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/system/workspace/uws/option?keyword=admin')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<UserSnake | null>).data;
    // Admin should be found by account substring 'admin'.
    expect(data).not.toBeNull();
    expect(data!.account).toBe(SEED.admin.account);
    expect(data!).toHaveProperty('name');
    expect(data!).toHaveProperty('create_time');
  });

  it('GET /system/workspace/uws/option?keyword=<email> resolves the admin user', async () => {
    const res = await request(app.getHttpServer())
      .get(
        '/api/v1/system/workspace/uws/option?keyword=admin%40queryprism.local',
      )
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    const data = (res.body as ApiEnvelope<UserSnake | null>).data;
    // The add-member dialog must resolve users by email too.
    expect(data).not.toBeNull();
    expect(data!.account).toBe(SEED.admin.account);
  });

  it('GET /system/workspace/uws/option?keyword=nonexistent returns null', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/system/workspace/uws/option?keyword=zzz-no-such-user-zzz')
      .set(TOKEN_HEADER, token);
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<UserSnake | null>).data).toBeNull();
  });

  // ─── uws mutations (routes 9-11 — polymorphic by oid) ──────────────────

  // The mutation cases act on a dedicated member + workspace, never on the
  // seed admin (whose bindings other spec files rely on).

  it('POST /system/workspace/uws with oid bulk-adds (idempotent re-bind)', async () => {
    const ws = await createWs();
    const member = await createMember(ws); // factory bound them at weight 0
    expect(await weightOf(member.uid, ws)).toBe(0);
    const res = await api()
      .post('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, token)
      .send({ uid_list: [member.uid], oid: ws, weight: 1 });
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // Verify weight updated to 1.
    expect(await weightOf(member.uid, ws)).toBe(1);
    // Re-binding is idempotent: still one row for the member.
    const again = await api()
      .post('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, token)
      .send({ uid_list: [member.uid], oid: ws, weight: 1 });
    expect(again.status).toBe(200);
    expect(
      (await uwsPager(ws)).items.filter((u) => u.id === member.uid),
    ).toHaveLength(1);
  });

  it('PUT /system/workspace/uws updates a single user weight (uid, not uid_list)', async () => {
    const ws = await createWs();
    const member = await createMember(ws);
    await api()
      .post('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, token)
      .send({ uid_list: [member.uid], oid: ws, weight: 1 });
    expect(await weightOf(member.uid, ws)).toBe(1);
    const res = await api()
      .put('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, token)
      .send({ uid: member.uid, oid: ws, weight: 0 });
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // Verify weight back to 0.
    expect(await weightOf(member.uid, ws)).toBe(0);
  });

  it('DELETE /system/workspace/uws with oid removes the binding', async () => {
    const ws = await createWs();
    const member = await createMember(ws);
    expect(await weightOf(member.uid, ws)).toBe(0);
    const res = await api()
      .delete('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, token)
      .send({ uid_list: [member.uid], oid: ws });
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // Verify the member is no longer in that workspace's user list.
    expect(await weightOf(member.uid, ws)).toBeUndefined();
  });

  it('POST /system/workspace/uws without oid registers into default ws (oid=1, weight=0)', async () => {
    const member = await createMember(); // bound only to a fresh workspace
    expect(await weightOf(member.uid, defaultWsOid)).toBeUndefined();
    const res = await api()
      .post('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, token)
      .send({ uid_list: [member.uid] }); // no oid, no weight
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // Verify the member is now in the default workspace with weight 0.
    expect(await weightOf(member.uid, defaultWsOid)).toBe(0);
  });

  it('DELETE /system/workspace/uws without oid removes ALL bindings (system-wide)', async () => {
    const ws = await createWs();
    const member = await createMember(ws); // binding #1
    await api()
      .post('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, token)
      .send({ uid_list: [member.uid] }); // binding #2: the default workspace
    expect(await weightOf(member.uid, defaultWsOid)).toBe(0);
    const res = await api()
      .delete('/api/v1/system/workspace/uws')
      .set(TOKEN_HEADER, token)
      .send({ uid_list: [member.uid] }); // no oid → system-wide removal
    expect(res.status).toBe(200);
    expect((res.body as ApiEnvelope<{ success: true }>).data.success).toBe(
      true,
    );
    // Both bindings are gone — the member left every workspace list…
    expect(await weightOf(member.uid, defaultWsOid)).toBeUndefined();
    expect(await weightOf(member.uid, ws)).toBeUndefined();
    // …and the system-wide list (users with ≥1 binding) no longer has them.
    expect((await uwsPager()).items.some((u) => u.id === member.uid)).toBe(
      false,
    );
  });
});
