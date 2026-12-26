// DashboardService unit tests.
//
// Service shape:
// - list_resource: filter by oid + createBy + optional nodeType; build tree
// - load_resource: full row + create_name/update_name via User lookup;
//   403 ownership check (createBy !== current user id)
// - create_resource/create_canvas: the check_name rule is enforced on the
//   write too (one row per workspace + creator + name; DASHX-04). Sets createBy = uid.
// - update_resource: same rule on a rename, self excluded. Sets updateBy = uid.
// - check_name (validate_name): opt-based uniqueness, returns boolean
// - delete_resource: ownership 403 + folder-not-empty guard (safety: refuse
//   to delete a non-empty folder)
// - move_resource: QueryPrism implements pid+level update for frontend parity
//
// Per plan: `tree()`/`saveCanvas(id, dto)` signatures preserved. `tree()` is a
// thin wrapper over listResource(). saveCanvas stays (version-bump path) even
// though the new controller routes through updateCanvas instead.
import {
  requestContextStorage,
  type CurrentUserInfo,
} from '../common/context/request-context';
import { DashboardService } from './dashboard.service';
import type { CoreDashboard, Prisma } from '@prisma/client';
import type { User } from '@prisma/client';

function withUser<T>(oid: number, fn: () => Promise<T>, uid = 1): Promise<T> {
  return requestContextStorage.run(
    { user: { id: uid, account: 'tester', oid, language: 'zh-CN' } },
    fn,
  );
}

type MockPrisma = {
  coreDashboard: {
    create: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    findFirst: jest.Mock;
    findMany: jest.Mock;
    count: jest.Mock;
  };
  user: {
    findUnique: jest.Mock;
  };
  dashboardEmbed: {
    deleteMany: jest.Mock;
  };
  $transaction: jest.Mock;
};

function makeService(prisma: MockPrisma) {
  return new DashboardService(
    prisma as unknown as never,
    {
      execSql: jest.fn().mockResolvedValue({ columns: [], rows: [] }),
    } as never,
  );
}

function dash(
  partial: Partial<CoreDashboard> & { id: number; name: string },
): CoreDashboard {
  return {
    pid: null,
    oid: 1,
    level: 0,
    nodeType: 'leaf',
    type: 'dashboard',
    canvasStyleData: null,
    componentData: null,
    canvasViewInfo: null,
    mobileLayout: null,
    filters: null,
    status: 'active',
    version: 1,
    contentId: null,
    createBy: 1,
    updateBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...partial,
  };
}

function user(partial: Partial<User> & { id: number }): User {
  return {
    account: 'admin',
    password: 'hash',
    oid: 1,
    status: 1,
    origin: 0,
    name: 'Admin',
    email: null,
    language: 'zh-CN',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...partial,
  };
}

function makePrisma(): MockPrisma {
  return {
    coreDashboard: {
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
    },
    dashboardEmbed: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    // the array form: every statement is a Prisma promise — resolve them all
    $transaction: jest.fn((ops: Array<Promise<unknown>>) => Promise.all(ops)),
  };
}

describe('DashboardService', () => {
  let prisma: MockPrisma;

  beforeEach(() => {
    prisma = makePrisma();
  });

  describe('listResource / tree', () => {
    it('filters by oid + createBy and nests by pid (roots first); admin also sees legacy NULL-createBy rows (P1-3)', async () => {
      const root1 = dash({ id: 1, name: 'r1', pid: null, nodeType: 'folder' });
      const root2 = dash({ id: 2, name: 'r2', pid: null });
      const child1 = dash({ id: 3, name: 'c1', pid: 1 });
      const grandchild = dash({ id: 4, name: 'g1', pid: 3 });
      prisma.coreDashboard.findMany.mockResolvedValue([
        root1,
        root2,
        child1,
        grandchild,
      ]);
      const svc = makeService(prisma);
      const tree = await withUser(1, () => svc.listResource());
      // uid 1 → owned rows OR legacy NULL-createBy rows (P1-3).
      expect(prisma.coreDashboard.findMany).toHaveBeenCalledWith({
        where: {
          oid: 1,
          OR: [{ createBy: 1 }, { createBy: null }],
        },
        orderBy: { createdAt: 'desc' },
      });
      expect(tree.map((n) => n.id)).toEqual([1, 2]);
      expect(tree[0].children.map((n) => n.id)).toEqual([3]);
      expect(tree[0].children[0].children.map((n) => n.id)).toEqual([4]);
    });

    it('non-admin users do NOT see legacy NULL-createBy rows', async () => {
      prisma.coreDashboard.findMany.mockResolvedValue([]);
      const svc = makeService(prisma);
      await withUser(1, () => svc.listResource(), 2);
      expect(prisma.coreDashboard.findMany).toHaveBeenCalledWith({
        where: { oid: 1, createBy: 2 },
        orderBy: { createdAt: 'desc' },
      });
    });

    it('filters by node_type when provided (folder-only for parent select)', async () => {
      prisma.coreDashboard.findMany.mockResolvedValue([
        dash({ id: 1, name: 'f', nodeType: 'folder' }),
      ]);
      const svc = makeService(prisma);
      await withUser(1, () => svc.listResource('folder'));
      expect(prisma.coreDashboard.findMany).toHaveBeenCalledWith({
        where: {
          oid: 1,
          OR: [{ createBy: 1 }, { createBy: null }],
          nodeType: 'folder',
        },
        orderBy: { createdAt: 'desc' },
      });
    });

    it('tree() is a thin wrapper over listResource() (signature preserved)', async () => {
      prisma.coreDashboard.findMany.mockResolvedValue([
        dash({ id: 1, name: 'r', pid: null }),
      ]);
      const svc = makeService(prisma);
      const tree = await withUser(1, () => svc.tree());
      expect(tree).toHaveLength(1);
      expect(tree[0].id).toBe(1);
    });
  });

  describe('loadResource', () => {
    it('returns row + create_name/update_name via User lookup', async () => {
      const r = dash({
        id: 10,
        name: '销售看板',
        createBy: 1,
        updateBy: 2,
      });
      prisma.coreDashboard.findFirst.mockResolvedValue(r);
      prisma.user.findUnique
        .mockResolvedValueOnce(user({ id: 1, name: 'admin' }))
        .mockResolvedValueOnce(user({ id: 2, name: 'editor' }));
      const svc = makeService(prisma);
      const row = await withUser(1, () => svc.loadResource(10));
      expect(row.id).toBe(10);
      expect(row.createName).toBe('admin');
      expect(row.updateName).toBe('editor');
    });

    it('throws 404 when not found', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(null);
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.loadResource(99)),
      ).rejects.toMatchObject({
        status: 404,
      });
    });

    it('throws 403 when createBy !== current user id (ownership)', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 10, name: 'n', createBy: 999 }), // owned by another user
      );
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.loadResource(10)),
      ).rejects.toMatchObject({
        status: 403,
      });
      // User lookup must not happen when ownership fails
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('lets uid 1 load a legacy NULL-createBy row it lists (P1-3); other users still get 403', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 11, name: 'legacy', createBy: null }),
      );
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.loadResource(11)),
      ).resolves.toMatchObject({ id: 11 });
      await expect(
        withUser(1, () => svc.loadResource(11), 2),
      ).rejects.toMatchObject({ status: 403 });
    });

    it('falls back create_name to account when User.name is null (§85 fallback)', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 1, name: 'n', createBy: 1, updateBy: null }),
      );
      prisma.user.findUnique.mockResolvedValueOnce(
        user({ id: 1, name: null, account: 'alice' }),
      );
      const svc = makeService(prisma);
      const row = await withUser(1, () => svc.loadResource(1));
      expect(row.createName).toBe('alice'); // name null → account fallback
      expect(row.updateName).toBeNull(); // updateBy null → null
    });
  });

  describe('createResource (folder, no canvas)', () => {
    it('normalizes pid "root" → null, sets createBy, derives level 0 for root', async () => {
      prisma.coreDashboard.create.mockResolvedValue(
        dash({ id: 10, name: '目录', nodeType: 'folder' }),
      );
      const svc = makeService(prisma);
      const row = await withUser(1, () =>
        svc.createResource({
          name: '目录',
          pid: 'root',
          node_type: 'folder',
          type: 'dashboard',
          level: 0,
        }),
      );
      expect(row.id).toBe(10);
      expect(prisma.coreDashboard.create).toHaveBeenCalledWith({
        data: {
          oid: 1,
          name: '目录',
          pid: null,
          nodeType: 'folder',
          type: 'dashboard',
          level: 0,
          createBy: 1,
        },
      });
    });

    it('derives level from parent folder when pid is a number', async () => {
      // findFirst: the parent lookup, then the name-uniquity check (no clash)
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(
          dash({ id: 5, name: '父', level: 2, nodeType: 'folder' }),
        )
        .mockResolvedValueOnce(null);
      prisma.coreDashboard.create.mockResolvedValue(
        dash({ id: 11, name: '子', pid: 5, level: 3 }),
      );
      const svc = makeService(prisma);
      const row = await withUser(1, () =>
        svc.createResource({ name: '子', pid: 5, node_type: 'leaf' }),
      );
      expect(row.level).toBe(3);
      expect(prisma.coreDashboard.create).toHaveBeenCalledWith({
        data: {
          oid: 1,
          name: '子',
          pid: 5,
          nodeType: 'leaf',
          type: null,
          level: 3,
          createBy: 1,
        },
      });
    });
  });

  describe('createCanvas (leaf with canvas)', () => {
    it('JSON.parses canvas strings + sets createBy', async () => {
      prisma.coreDashboard.create.mockResolvedValue(
        dash({ id: 12, name: '看板', nodeType: 'leaf' }),
      );
      const svc = makeService(prisma);
      await withUser(1, () =>
        svc.createCanvas({
          name: '看板',
          pid: 'root',
          node_type: 'leaf',
          type: 'dashboard',
          level: 1,
          component_data: JSON.stringify([{ id: 'c1', component: 'SQText' }]),
          canvas_style_data: JSON.stringify({ background: '#fff' }),
          canvas_view_info: JSON.stringify({ c1: { x: 10 } }),
        }),
      );
      const calls = prisma.coreDashboard.create.mock.calls as Array<
        Array<{ data: Prisma.CoreDashboardCreateInput }>
      >;
      expect(calls[0][0].data).toMatchObject({
        oid: 1,
        name: '看板',
        pid: null,
        nodeType: 'leaf',
        createBy: 1,
      });
      // Canvas fields parsed from JSON strings to objects (Prisma.Json)
      expect(calls[0][0].data.componentData).toEqual([
        { id: 'c1', component: 'SQText' },
      ]);
      expect(calls[0][0].data.canvasStyleData).toEqual({ background: '#fff' });
      expect(calls[0][0].data.canvasViewInfo).toEqual({ c1: { x: 10 } });
    });

    it('handles missing canvas fields gracefully (undefined → Prisma default null)', async () => {
      prisma.coreDashboard.create.mockResolvedValue(
        dash({ id: 13, name: 'n' }),
      );
      const svc = makeService(prisma);
      await withUser(1, () =>
        svc.createCanvas({ name: 'n', node_type: 'leaf' }),
      );
      const calls = prisma.coreDashboard.create.mock.calls as Array<
        Array<{ data: Record<string, unknown> }>
      >;
      // No canvas keys in data when dto fields absent
      expect(calls[0][0].data).not.toHaveProperty('componentData');
      expect(calls[0][0].data).not.toHaveProperty('canvasStyleData');
    });
  });

  it('createResource refuses a name that is not a string, before any lookup (FUZZ-01)', async () => {
    const svc = makeService(prisma);
    // an object used to reach the uniqueness lookup as a filter matching
    // every row (400 naming "[object Object]"), a missing name as the same
    for (const body of [{ name: {} }, { name: { nested: 1 } }, { pid: 0 }]) {
      await expect(
        withUser(1, () => svc.createResource(body as never)),
      ).rejects.toMatchObject({ status: 400 });
    }
    // refused before any lookup (these bodies have no parent to derive from)
    expect(prisma.coreDashboard.findFirst).not.toHaveBeenCalled();
    expect(prisma.coreDashboard.create).not.toHaveBeenCalled();
  });

  it('check_name refuses a name that is not a string (FUZZ-01)', async () => {
    const svc = makeService(prisma);
    await expect(
      withUser(1, () =>
        svc.validateName({ name: {} as never, opt: 'newLeaf' }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(prisma.coreDashboard.count).not.toHaveBeenCalled();
  });

  it('createResource refuses a name the creator already used (DASHX-04)', async () => {
    prisma.coreDashboard.findFirst.mockResolvedValue(
      dash({ id: 3, name: '目录', createBy: 1 }),
    );
    const svc = makeService(prisma);
    // the spec's user reads zh-CN: the message names the dashboard either way
    await expect(
      withUser(1, () => svc.createResource({ name: '目录', pid: 0 })),
    ).rejects.toThrow(/目录/);
    expect(prisma.coreDashboard.create).not.toHaveBeenCalled();
    // the lookup is the check_name rule: workspace + creator + name
    expect(prisma.coreDashboard.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { oid: 1, createBy: 1, name: '目录' },
      }),
    );
  });

  describe('updateResource (rename only)', () => {
    it('refuses a rename onto a name the creator already used, and skips the lookup when unchanged', async () => {
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(dash({ id: 7, name: '旧名', createBy: 1 }))
        .mockResolvedValueOnce(dash({ id: 9, name: '新名', createBy: 1 }));
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.updateResource(7, { name: '新名' })),
      ).rejects.toThrow(/新名/);
      // self excluded from the lookup
      expect(prisma.coreDashboard.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { oid: 1, createBy: 1, name: '新名', id: { not: 7 } },
        }),
      );
      // same name → no lookup at all
      prisma.coreDashboard.findFirst.mockClear();
      prisma.coreDashboard.findFirst.mockResolvedValueOnce(
        dash({ id: 7, name: '旧名', createBy: 1 }),
      );
      await withUser(1, () => svc.updateResource(7, { name: '旧名' }));
      expect(prisma.coreDashboard.findFirst).toHaveBeenCalledTimes(1);
    });
    it('updates name + updateBy; the new name must be free for the creator (self excluded)', async () => {
      // findFirst: the row, then the uniqueness lookup (no clash)
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(dash({ id: 7, name: '旧名', createBy: 1 }))
        .mockResolvedValueOnce(null);
      prisma.coreDashboard.update.mockResolvedValue(
        dash({ id: 7, name: '新名' }),
      );
      const svc = makeService(prisma);
      const row = await withUser(1, () =>
        svc.updateResource(7, { name: '新名' }),
      );
      expect(row.name).toBe('新名');
      expect(prisma.coreDashboard.count).not.toHaveBeenCalled();
      expect(prisma.coreDashboard.update).toHaveBeenCalledWith({
        where: { id: 7 },
        data: { name: '新名', updateBy: 1 },
      });
    });

    it('throws 404 when not found', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(null);
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.updateResource(99, { name: 'x' })),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('throws 403 when the row belongs to another user (ownership, like load/delete/move)', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 7, name: 'n', createBy: 999 }),
      );
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.updateResource(7, { name: 'x' })),
      ).rejects.toMatchObject({ status: 403 });
      expect(prisma.coreDashboard.update).not.toHaveBeenCalled();
    });
  });

  describe('updateCanvas (name + canvas, no version bump)', () => {
    it('updates name + canvas fields + updateBy, no version bump', async () => {
      // findFirst: the row, then the name-uniquity check of the rename (free)
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(
          dash({ id: 8, name: 'old', createBy: 1, version: 3 }),
        )
        .mockResolvedValueOnce(null);
      prisma.coreDashboard.update.mockResolvedValue(
        dash({ id: 8, name: 'new', version: 3 }), // version unchanged
      );
      const svc = makeService(prisma);
      const row = await withUser(1, () =>
        svc.updateCanvas(8, {
          name: 'new',
          component_data: JSON.stringify([{ id: 'c1', component: 'SQText' }]),
          canvas_style_data: JSON.stringify({ bg: '#fff' }),
          canvas_view_info: JSON.stringify({ c1: { x: 1 } }),
        }),
      );
      expect(row.name).toBe('new');
      expect(row.version).toBe(3); // NOT bumped
      expect(prisma.coreDashboard.update).toHaveBeenCalledWith({
        where: { id: 8 },
        data: {
          name: 'new',
          updateBy: 1,
          componentData: [{ id: 'c1', component: 'SQText' }],
          canvasStyleData: { bg: '#fff' },
          canvasViewInfo: { c1: { x: 1 } },
        },
      });
    });

    it('throws 403 when the row belongs to another user (no overwrite of a foreign canvas)', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 8, name: 'n', createBy: 999 }),
      );
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.updateCanvas(8, { name: 'x' })),
      ).rejects.toMatchObject({ status: 403 });
      expect(prisma.coreDashboard.update).not.toHaveBeenCalled();
    });

    it('refuses a rename onto a name the creator already used (DASHX-04b)', async () => {
      // findFirst: the row, then the uniqueness lookup (a clash)
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(dash({ id: 8, name: 'old', createBy: 1 }))
        .mockResolvedValueOnce(dash({ id: 9, name: 'taken', createBy: 1 }));
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.updateCanvas(8, { name: 'taken' })),
      ).rejects.toThrow(/taken/);
      // self excluded from the lookup
      expect(prisma.coreDashboard.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { oid: 1, createBy: 1, name: 'taken', id: { not: 8 } },
        }),
      );
      expect(prisma.coreDashboard.update).not.toHaveBeenCalled();
    });
  });

  describe('validateName (check_name route)', () => {
    it('newLeaf: returns true when no collision (oid + createBy + name)', async () => {
      prisma.coreDashboard.count.mockResolvedValue(0);
      const svc = makeService(prisma);
      const ok = await withUser(1, () =>
        svc.validateName({ name: 'free', opt: 'newLeaf' }),
      );
      expect(ok).toBe(true);
      expect(prisma.coreDashboard.count).toHaveBeenCalledWith({
        where: { oid: 1, createBy: 1, name: 'free' },
      });
    });

    it('newFolder: returns false on collision', async () => {
      prisma.coreDashboard.count.mockResolvedValue(1);
      const svc = makeService(prisma);
      const ok = await withUser(1, () =>
        svc.validateName({ name: 'dup', opt: 'newFolder' }),
      );
      expect(ok).toBe(false);
    });

    it('rename: excludes self id from collision check', async () => {
      prisma.coreDashboard.count.mockResolvedValue(0);
      const svc = makeService(prisma);
      const ok = await withUser(1, () =>
        svc.validateName({ name: 'mine', opt: 'rename', id: 7 }),
      );
      expect(ok).toBe(true);
      expect(prisma.coreDashboard.count).toHaveBeenCalledWith({
        where: { oid: 1, createBy: 1, name: 'mine', id: { not: 7 } },
      });
    });

    it('rename: throws 400 when id missing', async () => {
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.validateName({ name: 'x', opt: 'rename' })),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('throws 400 on invalid opt', async () => {
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.validateName({ name: 'x', opt: 'bogus' })),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('remove (delete_resource)', () => {
    it('refuses non-empty folder (400) — QueryPrism safety deviation §107', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 3, name: '目录', nodeType: 'folder', createBy: 1 }),
      );
      prisma.coreDashboard.count.mockResolvedValue(1); // has children
      const svc = makeService(prisma);
      await expect(withUser(1, () => svc.remove(3))).rejects.toMatchObject({
        status: 400,
      });
      expect(prisma.coreDashboard.delete).not.toHaveBeenCalled();
    });

    it('deletes empty panel owned by current user', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 4, name: '看板', nodeType: 'leaf', createBy: 1 }),
      );
      prisma.coreDashboard.count.mockResolvedValue(0);
      prisma.coreDashboard.delete.mockResolvedValue(dash({ id: 4 }));
      const svc = makeService(prisma);
      const res = await withUser(1, () => svc.remove(4));
      expect(res).toEqual({ success: true });
      expect(prisma.coreDashboard.delete).toHaveBeenCalledWith({
        where: { id: 4 },
      });
    });

    it('throws 403 when not owned by current user', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 5, name: 'n', createBy: 999 }),
      );
      const svc = makeService(prisma);
      await expect(withUser(1, () => svc.remove(5))).rejects.toMatchObject({
        status: 403,
      });
    });
  });

  describe('moveResource (move_resource)', () => {
    it('updates pid + level + updateBy (move to root when pid=null)', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 5, name: 'n', pid: 3, createBy: 1, level: 2 }),
      );
      prisma.coreDashboard.update.mockResolvedValue(
        dash({ id: 5, name: 'n', pid: null, level: 0 }),
      );
      const svc = makeService(prisma);
      const res = await withUser(1, () => svc.moveResource(5, null));
      expect(res).toEqual({ success: true });
      expect(prisma.coreDashboard.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: { pid: null, level: 0, updateBy: 1 },
      });
    });

    it('derives level from new parent when pid is a number', async () => {
      const parent = dash({
        id: 7,
        name: 'newparent',
        level: 1,
        nodeType: 'folder',
        createBy: 1,
      });
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(dash({ id: 5, name: 'n', createBy: 1 })) // existing
        .mockResolvedValueOnce(parent) // target folder (ownership + kind)
        .mockResolvedValueOnce(parent); // deriveLevel
      prisma.coreDashboard.update.mockResolvedValue(
        dash({ id: 5, pid: 7, level: 2 }),
      );
      const svc = makeService(prisma);
      await withUser(1, () => svc.moveResource(5, 7));
      expect(prisma.coreDashboard.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: { pid: 7, level: 2, updateBy: 1 },
      });
    });

    it.each([
      ['itself', 5, 5],
      ['a descendant', 5, 7],
      ['a leaf', 7, 5],
    ])('refuses a move into %s (400, no write)', async (_case, id, pid) => {
      // node 5 is the parent of folder 7: moving 5 under 7 is a cycle.
      const node = dash({ id, name: 'n', createBy: 1, nodeType: 'leaf' });
      const child = dash({
        id: 7,
        name: 'child',
        createBy: 1,
        nodeType: 'folder',
        pid: 5,
      });
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(pid === null ? node : node) // existing
        .mockResolvedValueOnce(_case === 'a leaf' ? node : child);
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.moveResource(id, pid)),
      ).rejects.toMatchObject({ status: 400 });
      expect(prisma.coreDashboard.update).not.toHaveBeenCalled();
    });

    it('throws 403 when not owned', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 5, name: 'n', createBy: 999 }),
      );
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.moveResource(5, null)),
      ).rejects.toMatchObject({
        status: 403,
      });
    });
  });

  describe('saveCanvas (signature preserved per plan; version-bump path)', () => {
    it('writes 4 canvas fields + bumps version', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 8, name: 'k', version: 1 }),
      );
      prisma.coreDashboard.update.mockResolvedValue(
        dash({ id: 8, name: 'k', version: 2 }),
      );
      const svc = makeService(prisma);
      const components = [{ type: 'sq-text', props: { text: 'hi' } }];
      const view = [{ x: 10, y: 10, w: 200, h: 100 }];
      const row = await withUser(1, () =>
        svc.saveCanvas(8, {
          componentData: components,
          canvasViewInfo: view,
          canvasStyleData: { background: '#fff' },
        }),
      );
      expect(row.version).toBe(2);
      expect(prisma.coreDashboard.update).toHaveBeenCalledWith({
        where: { id: 8 },
        data: {
          canvasStyleData: { background: '#fff' },
          componentData: components,
          canvasViewInfo: view,
          mobileLayout: undefined,
          version: { increment: 1 },
        },
      });
    });
  });

  // --- appended branch-sweep tests ---------------------------------------

  describe('normalizePid / parseCanvasJson edges', () => {
    it('normalizes a non-numeric or non-positive pid to null (root level 0)', async () => {
      prisma.coreDashboard.create.mockResolvedValue(dash({ id: 20 }));
      const svc = makeService(prisma);
      await withUser(1, () => svc.createResource({ name: 'a', pid: 'abc' }));
      await withUser(1, () => svc.createResource({ name: 'b', pid: '-3' }));
      expect(prisma.coreDashboard.create.mock.calls[0][0].data.pid).toBeNull();
      expect(prisma.coreDashboard.create.mock.calls[1][0].data.pid).toBeNull();
    });

    it('defaults node_type to leaf on createResource/createCanvas', async () => {
      prisma.coreDashboard.create.mockResolvedValue(dash({ id: 21 }));
      const svc = makeService(prisma);
      await withUser(1, () => svc.createResource({ name: 'n' }));
      await withUser(1, () => svc.createCanvas({ name: 'c' }));
      expect(prisma.coreDashboard.create.mock.calls[0][0].data.nodeType).toBe(
        'leaf',
      );
      expect(prisma.coreDashboard.create.mock.calls[1][0].data.nodeType).toBe(
        'leaf',
      );
    });

    it('stores a legacy object canvas field as-is and refuses an invalid JSON string (DASHX-06)', async () => {
      prisma.coreDashboard.create.mockResolvedValue(dash({ id: 22 }));
      prisma.coreDashboard.findFirst.mockResolvedValue(null);
      const svc = makeService(prisma);
      // legacy Phase 6 object body: validated like a parsed string, stored as-is
      await withUser(1, () =>
        svc.createCanvas({
          name: 'n',
          component_data: [{ id: 'c1', component: 'SQText' }] as never,
          canvas_style_data: '{}',
        }),
      );
      const data = prisma.coreDashboard.create.mock.calls[0][0].data as Record<
        string,
        unknown
      >;
      expect(data.componentData).toEqual([{ id: 'c1', component: 'SQText' }]);
      // a non-empty string that is not JSON used to be dropped silently (200,
      // nothing stored); it is a 400 now
      await expect(
        withUser(1, () =>
          svc.createCanvas({ name: 'n2', canvas_style_data: '{oops' }),
        ),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('refuses canvas shapes the preview could not render (DASHX-06)', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(null);
      const svc = makeService(prisma);
      for (const bad of [
        { component_data: '{}' }, // not an array
        { component_data: '[{"id":"c1"}]' }, // no component type
        { component_data: '[{"component":"SQText"}]' }, // no id
        { component_data: '["junk"]' },
        { component_data: '[]', canvas_style_data: '[]' }, // style must be an object
        { component_data: '[]', canvas_view_info: '"x"' },
      ]) {
        await expect(
          withUser(1, () => svc.createCanvas({ name: 'n', ...bad })),
        ).rejects.toMatchObject({ status: 400 });
      }
      expect(prisma.coreDashboard.create).not.toHaveBeenCalled();
      // an empty string still means "don't set"
      prisma.coreDashboard.create.mockResolvedValue(dash({ id: 24 }));
      await withUser(1, () =>
        svc.createCanvas({
          name: 'n',
          component_data: '',
          canvas_style_data: '',
        }),
      );
      const data = prisma.coreDashboard.create.mock.calls[0][0].data as Record<
        string,
        unknown
      >;
      expect(data).not.toHaveProperty('componentData');
      expect(data).not.toHaveProperty('canvasStyleData');
    });

    it('updateCanvas with name only leaves canvas fields untouched', async () => {
      // findFirst: the row, then the rename's uniqueness check (free)
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(dash({ id: 23, name: 'old', createBy: 1 }))
        .mockResolvedValueOnce(null);
      prisma.coreDashboard.update.mockResolvedValue(dash({ id: 23 }));
      const svc = makeService(prisma);
      await withUser(1, () => svc.updateCanvas(23, { name: 'renamed' }));
      expect(prisma.coreDashboard.update).toHaveBeenCalledWith({
        where: { id: 23 },
        data: { name: 'renamed', updateBy: 1 },
      });
    });
  });

  describe('loadResource edges', () => {
    it('falls back to null create_name when the creator row was deleted', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 30, createBy: 1, updateBy: null }),
      );
      prisma.user.findUnique.mockResolvedValue(null);
      const svc = makeService(prisma);
      const row = await withUser(1, () => svc.loadResource(30));
      expect(row.createName).toBeNull();
      expect(row.updateName).toBeNull();
    });

    it('404s when the parent folder vanished between pick and create', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(null);
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.createResource({ name: 'orphan', pid: 77 })),
      ).rejects.toMatchObject({ status: 404 });
      expect(prisma.coreDashboard.create).not.toHaveBeenCalled();
    });
  });

  describe('injectCanvasData (load_resource refresh)', () => {
    const execSql = jest.fn();

    function chartService(p: MockPrisma) {
      return new DashboardService(
        p as unknown as never,
        {
          execSql,
        } as never,
      );
    }

    it('returns non-object canvas_view_info verbatim (string / array)', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValueOnce(
        dash({ id: 31, createBy: 1, canvasViewInfo: 'plain-string' }),
      );
      prisma.coreDashboard.findFirst.mockResolvedValueOnce(
        dash({ id: 31, createBy: 1, canvasViewInfo: [1, 2] }),
      );
      const svc = chartService(prisma);
      expect(
        (await withUser(1, () => svc.loadResource(31))).canvasViewInfo,
      ).toBe('plain-string');
      expect(
        (await withUser(1, () => svc.loadResource(31))).canvasViewInfo,
      ).toEqual([1, 2]);
      expect(execSql).not.toHaveBeenCalled();
    });

    it('skips null/scalar/array items and charts without a usable datasource/sql', async () => {
      const view = {
        c1: null,
        c2: 'text',
        c3: ['arr'],
        c4: { datasource: 'abc', sql: 'SELECT 1' },
        c5: { datasource: 1, sql: 42 },
        c6: { datasource: 1, sql: '   ' },
      };
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 32, createBy: 1, canvasViewInfo: view }),
      );
      const svc = chartService(prisma);
      const row = await withUser(1, () => svc.loadResource(32));
      expect(row.canvasViewInfo).toEqual(view); // untouched
      expect(execSql).not.toHaveBeenCalled();
    });

    it('refreshes valid charts: keeps data meta, defaults missing data, records failures', async () => {
      execSql.mockImplementation((_id: number, sql: string) => {
        if (sql.includes('nine')) return Promise.reject(new Error('db nine'));
        // deliberate non-Error rejection: exercises the String(e) fallback arm
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        if (sql.includes('raw')) return Promise.reject('raw failure');
        return Promise.resolve({ columns: ['v'], rows: [[sql]] });
      });
      const view = {
        okWithMeta: { datasource: 1, sql: 'SELECT 7', data: { meta: 'keep' } },
        okNoData: { datasource: 1, sql: 'SELECT 8' },
        failError: { datasource: 1, sql: 'SELECT nine' },
        failRaw: { datasource: 1, sql: 'SELECT raw' },
      };
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 33, createBy: 1, canvasViewInfo: view }),
      );
      const svc = chartService(prisma);
      const row = await withUser(1, () => svc.loadResource(33));
      const out = row.canvasViewInfo as Record<string, Record<string, unknown>>;

      expect(out.okWithMeta.status).toBe('success');
      expect(out.okWithMeta.message).toBe('');
      expect(out.okWithMeta.data).toEqual({
        meta: 'keep',
        data: [{ v: 'SELECT 7' }],
      });

      expect(out.okNoData.status).toBe('success');
      expect(out.okNoData.data).toEqual({ data: [{ v: 'SELECT 8' }] });

      expect(out.failError.status).toBe('failed');
      expect(out.failError.message).toBe('db nine');
      expect(out.failRaw.status).toBe('failed');
      expect(out.failRaw.message).toBe('raw failure');
    });
  });

  describe('SQL views + filters (dashboard-params)', () => {
    const execSql = jest.fn();
    const filtersOf = (over: Record<string, unknown> = {}) =>
      JSON.stringify([
        {
          name: 'region',
          label: '区域',
          type: 'enum',
          default: 'north',
          options: [
            { label: 'N', value: 'north' },
            { label: 'E', value: 'east' },
          ],
          ...over,
        },
      ]);
    const svcWith = (exec: jest.Mock) =>
      new DashboardService(
        prisma as unknown as never,
        { execSql: exec } as never,
      );
    beforeEach(() => execSql.mockReset());

    it('loadResource substitutes {{param}} with the resolved default and reports resolvedParams', async () => {
      execSql.mockResolvedValue({ columns: ['v'], rows: [[1]] });
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({
          id: 50,
          createBy: 1,
          filters: [
            { name: 'd', label: '日期', type: 'date_range', default: 'today' },
          ],
          canvasViewInfo: {
            c1: { datasource: 1, sql: 'SELECT * FROM t WHERE d = {{d.start}}' },
          },
        }),
      );
      const row = await withUser(1, () => svcWith(execSql).loadResource(50));
      const today = new Date();
      const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      expect(execSql).toHaveBeenCalledWith(
        1,
        `SELECT * FROM t WHERE d = '${iso}'`,
      );
      expect(row.resolvedParams).toEqual({ d: [iso, iso] });
      expect(prisma.coreDashboard.update).not.toHaveBeenCalled();
    });

    it('loadResource with params uses them; a bad param fails only that view', async () => {
      execSql.mockResolvedValue({ columns: ['v'], rows: [[1]] });
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({
          id: 51,
          createBy: 1,
          filters: JSON.parse(filtersOf()),
          canvasViewInfo: {
            ok: { datasource: 1, sql: 'SELECT {{region}}' },
            bad: { datasource: 1, sql: 'SELECT {{nope}}' },
          },
        }),
      );
      const row = await withUser(1, () =>
        svcWith(execSql).loadResource(51, { region: 'east' }),
      );
      expect(execSql).toHaveBeenCalledWith(1, "SELECT 'east'");
      const out = row.canvasViewInfo as Record<string, Record<string, unknown>>;
      expect(out.ok.status).toBe('success');
      expect(out.bad.status).toBe('failed');
      expect(out.bad.message).toContain('nope'); // localized: zh-CN in this spec
      expect(row.resolvedParams).toEqual({ region: 'east' });
    });

    it('createCanvas validates the filters (JSON string) and stores them; invalid → 400, nothing created', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(null); // no parent
      prisma.coreDashboard.create.mockResolvedValue(dash({ id: 52 }));
      const svc = makeService(prisma);
      await withUser(1, () =>
        svc.createCanvas({ name: 'n', filters: filtersOf() }),
      );
      expect(prisma.coreDashboard.create.mock.calls[0][0].data.filters).toEqual(
        JSON.parse(filtersOf()),
      );
      await expect(
        withUser(1, () => svc.createCanvas({ name: 'n', filters: '{"a":1}' })),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        withUser(1, () => svc.createCanvas({ name: 'n', filters: 'not json' })),
      ).rejects.toMatchObject({ status: 400 });
      expect(prisma.coreDashboard.create).toHaveBeenCalledTimes(1);
    });

    it('updateCanvas sets filters when sent and leaves them alone when absent', async () => {
      // findFirst: the first save's row (same name → no lookup), then the
      // second save's row and its uniqueness check for the new name (free)
      prisma.coreDashboard.findFirst
        .mockResolvedValueOnce(dash({ id: 53, name: 'n', createBy: 1 }))
        .mockResolvedValueOnce(dash({ id: 53, name: 'n', createBy: 1 }))
        .mockResolvedValueOnce(null);
      prisma.coreDashboard.update.mockResolvedValue(dash({ id: 53 }));
      const svc = makeService(prisma);
      await withUser(1, () =>
        svc.updateCanvas(53, { name: 'n', filters: '[]' }),
      );
      expect(prisma.coreDashboard.update.mock.calls[0][0].data.filters).toEqual(
        [],
      );
      await withUser(1, () => svc.updateCanvas(53, { name: 'n2' }));
      expect(
        prisma.coreDashboard.update.mock.calls[1][0].data,
      ).not.toHaveProperty('filters');
    });

    it('queryViews is creator-only, runs only the asked components and persists nothing', async () => {
      execSql.mockResolvedValue({ columns: ['v'], rows: [[7]] });
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({
          id: 54,
          createBy: 1,
          filters: JSON.parse(filtersOf()),
          canvasViewInfo: {
            a: { datasource: 1, sql: 'SELECT {{region}}', data: { old: 1 } },
            b: { datasource: 1, sql: 'SELECT 2' },
            c: { datasource: 1 },
          },
        }),
      );
      const svc = svcWith(execSql);
      await expect(
        withUser(1, () => svc.queryViews(54), 2),
      ).rejects.toMatchObject({
        status: 403,
      });
      expect(execSql).not.toHaveBeenCalled();
      const out = await withUser(1, () =>
        svc.queryViews(54, { region: 'east' }, ['a', 'c']),
      );
      expect(execSql).toHaveBeenCalledTimes(1);
      expect(execSql).toHaveBeenCalledWith(1, "SELECT 'east'");
      expect(out.views).toEqual({
        a: { status: 'success', message: '', data: { data: [{ v: 7 }] } },
      });
      expect(out.params).toEqual({ region: 'east' });
      expect(prisma.coreDashboard.update).not.toHaveBeenCalled();
    });

    it('queryEmbedded needs no ownership; a failed view reports the reason', async () => {
      execSql.mockRejectedValue(new Error('boom'));
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({
          id: 55,
          createBy: 9,
          canvasViewInfo: { a: { datasource: 1, sql: 'SELECT 1' } },
        }),
      );
      const out = await withUser(1, () =>
        svcWith(execSql).queryEmbedded(55, 1),
      );
      expect(out.views.a).toEqual({
        status: 'failed',
        message: 'boom',
        data: { data: [] },
      });
      expect(out.params).toEqual({});
    });

    it('testSql substitutes then executes; a bad parameter is a 400 before any query', async () => {
      execSql.mockResolvedValue({ columns: ['v'], rows: [[1]] });
      const svc = svcWith(execSql);
      const out = await withUser(1, () =>
        svc.testSql(
          4,
          'SELECT {{region}}',
          JSON.parse(filtersOf()),
          { region: 'east' },
          10,
        ),
      );
      expect(execSql).toHaveBeenCalledWith(4, "SELECT 'east'", 10);
      expect(out.fields).toEqual(['v']);
      expect(out.sql).toBe("SELECT 'east'");
      await expect(
        withUser(1, () =>
          svc.testSql(4, 'SELECT {{region}}', JSON.parse(filtersOf()), {
            region: 'west',
          }),
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(execSql).toHaveBeenCalledTimes(1);
    });

    it('filterOptions: static list as stored, dynamic from the option SQL (value = 1st column), 400 unknown, 403 foreign', async () => {
      const exec = jest.fn().mockResolvedValue({
        columns: ['code', 'name'],
        rows: [
          ['a', 'Alpha'],
          ['b', null],
          ['a', 'dup'],
          ['', 'blank'],
          [3, 'Three'],
        ],
      });
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({
          id: 56,
          createBy: 1,
          filters: [
            ...JSON.parse(filtersOf()),
            {
              name: 'dyn',
              label: 'D',
              type: 'enum',
              optionSql: { datasource: 4, sql: 'SELECT code, name FROM c' },
            },
          ],
        }),
      );
      const svc = svcWith(exec);
      expect(await withUser(1, () => svc.filterOptions(56, 'region'))).toEqual([
        { label: 'N', value: 'north' },
        { label: 'E', value: 'east' },
      ]);
      expect(exec).not.toHaveBeenCalled();
      expect(await withUser(1, () => svc.filterOptions(56, 'dyn'))).toEqual([
        { value: 'a', label: 'Alpha' },
        { value: 'b', label: 'b' },
        { value: '3', label: 'Three' },
      ]);
      expect(exec).toHaveBeenCalledWith(4, 'SELECT code, name FROM c');
      await expect(
        withUser(1, () => svc.filterOptions(56, 'nope')),
      ).rejects.toMatchObject({
        status: 400,
      });
      await expect(
        withUser(1, () => svc.filterOptions(56, 'region'), 2),
      ).rejects.toMatchObject({
        status: 403,
      });
    });
  });

  describe('validateName guards', () => {
    it('400s on empty opt and non-integer rename id', async () => {
      const svc = makeService(prisma);
      await expect(
        withUser(1, () => svc.validateName({ name: 'x', opt: '' })),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        withUser(1, () =>
          svc.validateName({ name: 'x', opt: 'rename', id: 'abc' }),
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(prisma.coreDashboard.count).not.toHaveBeenCalled();
    });
  });

  describe('remove / tree edges', () => {
    it('deletes an empty folder (child-count guard passes)', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 40, nodeType: 'folder', createBy: 1 }),
      );
      prisma.coreDashboard.count.mockResolvedValue(0);
      prisma.coreDashboard.delete.mockResolvedValue(dash({ id: 40 }));
      const svc = makeService(prisma);
      await expect(withUser(1, () => svc.remove(40))).resolves.toEqual({
        success: true,
      });
      expect(prisma.coreDashboard.delete).toHaveBeenCalledWith({
        where: { id: 40 },
      });
    });

    it('deletes the embed links of the dashboard in the same transaction', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({ id: 5, createBy: 1 }),
      );
      prisma.coreDashboard.count.mockResolvedValue(0);
      prisma.coreDashboard.delete.mockResolvedValue(dash({ id: 5 }));
      const svc = makeService(prisma);
      await withUser(1, () => svc.remove(5));
      expect(prisma.dashboardEmbed.deleteMany).toHaveBeenCalledWith({
        where: { dashboardId: 5, oid: 1 },
      });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      // the dashboard delete rides in the SAME transaction
      expect(prisma.$transaction.mock.calls[0][0]).toHaveLength(2);
    });

    it('loadEmbedded reads by oid without an ownership check and refreshes the chart data', async () => {
      prisma.coreDashboard.findFirst.mockResolvedValue(
        dash({
          id: 6,
          oid: 2,
          createBy: 9, // not the caller
          canvasViewInfo: { c1: { datasource: 4, sql: 'SELECT 1' } },
        }),
      );
      const execSql = jest
        .fn()
        .mockResolvedValue({ columns: ['a'], rows: [[1]] });
      const svc = new DashboardService(
        prisma as unknown as never,
        { execSql } as never,
      );
      const row = await withUser(2, () => svc.loadEmbedded(6, 2), 3);
      expect(prisma.coreDashboard.findFirst).toHaveBeenCalledWith({
        where: { id: 6, oid: 2 },
      });
      expect(execSql).toHaveBeenCalledWith(4, 'SELECT 1');
      expect(
        (row.canvasViewInfo as Record<string, Record<string, unknown>>).c1
          .status,
      ).toBe('success');
      // a dashboard of another workspace does not exist for the embed
      prisma.coreDashboard.findFirst.mockResolvedValue(null);
      await expect(
        withUser(2, () => svc.loadEmbedded(6, 2), 3),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('surfaces an orphan (deleted parent) as a root node', async () => {
      prisma.coreDashboard.findMany.mockResolvedValue([
        dash({ id: 41, pid: 99 }), // parent 99 not in the row set
      ]);
      const svc = makeService(prisma);
      const tree = await withUser(1, () => svc.listResource());
      expect(tree).toHaveLength(1);
      expect(tree[0].id).toBe(41);
      expect(tree[0].children).toEqual([]);
    });
  });

  describe('currentUser guards', () => {
    it('401s without a user and when the user has no workspace binding', async () => {
      const svc = makeService(prisma);
      await expect(
        requestContextStorage.run({}, () => svc.listResource()),
      ).rejects.toMatchObject({ status: 401 });
      // assistant-token paths construct CurrentUserInfo without oid
      await expect(
        requestContextStorage.run(
          {
            user: { id: 5, account: 'a', language: 'zh-CN' } as CurrentUserInfo,
          },
          () => svc.listResource(),
        ),
      ).rejects.toMatchObject({ status: 401 });
      expect(prisma.coreDashboard.findMany).not.toHaveBeenCalled();
    });
  });
});
