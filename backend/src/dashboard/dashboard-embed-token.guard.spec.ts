import { JwtService } from '@nestjs/jwt';
import { ExecutionContext } from '@nestjs/common';
import {
  requestContextStorage,
  type RequestContextData,
} from '../common/context/request-context';
import {
  EmbedTokenGuard,
  type EmbedRequest,
} from './dashboard-embed-token.guard';
import { EMBED_PURPOSE, embedSigningSecret } from './dashboard-embed-policy';

const JWT_SECRET = 'unit-jwt-secret';
const SECRET = embedSigningSecret(JWT_SECRET);

function link(partial: Record<string, unknown> = {}) {
  return {
    id: 5,
    oid: 1,
    dashboardId: 9,
    name: 'q4',
    token: 't'.repeat(32),
    passwordHash: null,
    domain: null,
    expiresAt: null,
    status: 'active',
    runAsUid: 7,
    sessionVersion: 2,
    createBy: 7,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...partial,
  };
}

const MEMBER = {
  id: 7,
  account: 'ada',
  language: 'en',
  status: 1,
  userWorkspaces: [{ oid: 1 }],
};

function make(
  options: {
    link?: ReturnType<typeof link> | null;
    user?: Record<string, unknown> | null;
  } = {},
) {
  const jwt = new JwtService();
  const prisma = {
    dashboardEmbed: {
      findUnique: jest
        .fn()
        .mockResolvedValue(options.link === undefined ? link() : options.link),
    },
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue(options.user === undefined ? MEMBER : options.user),
    },
  };
  const guard = new EmbedTokenGuard(
    jwt,
    { get: () => JWT_SECRET } as never,
    prisma as never,
  );
  return { guard, jwt, prisma };
}

function run(guard: EmbedTokenGuard, header?: string) {
  const req: EmbedRequest = {
    header: (name: string) =>
      name === 'x-queryprism-embed-token' ? header : undefined,
  } as unknown as EmbedRequest;
  const store: RequestContextData = {};
  const ctx = {
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return requestContextStorage.run(store, async () => {
    const ok = await guard.canActivate(ctx);
    return { ok, req, store };
  });
}

const session = (jwt: JwtService, payload: Record<string, unknown>) =>
  jwt.sign(payload, { secret: SECRET });
const okPayload = { purpose: EMBED_PURPOSE, embed_id: 5, ver: 2 };

describe('EmbedTokenGuard', () => {
  it('accepts a session of the link and runs the request as its run-as user', async () => {
    const { guard, jwt } = make();
    const { ok, req, store } = await run(guard, session(jwt, okPayload));
    expect(ok).toBe(true);
    expect(req.user).toEqual({
      id: 7,
      account: 'ada',
      oid: 1,
      language: 'en',
    });
    expect(store.user).toEqual(req.user);
    expect(req.embed?.id).toBe(5);
  });

  it('accepts a Bearer prefix and refuses a missing / foreign / tampered token', async () => {
    const { guard, jwt } = make();
    expect((await run(guard, 'Bearer ' + session(jwt, okPayload))).ok).toBe(
      true,
    );
    await expect(run(guard)).rejects.toMatchObject({ status: 401 });
    // a login JWT (the login secret, no purpose) is not an embed session
    await expect(
      run(guard, jwt.sign({ sub: 7 }, { secret: JWT_SECRET })),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      run(guard, jwt.sign({ ...okPayload }, { secret: 'another' })),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      run(guard, session(jwt, { purpose: 'other', embed_id: 5, ver: 2 })),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      run(
        guard,
        session(jwt, { purpose: EMBED_PURPOSE, embed_id: '5', ver: 2 }),
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('refuses a session whose link is gone, disabled, expired or re-versioned', async () => {
    const gone = make({ link: null });
    await expect(
      run(gone.guard, session(gone.jwt, okPayload)),
    ).rejects.toMatchObject({ status: 404 });
    const off = make({ link: link({ status: 'disabled' }) });
    await expect(
      run(off.guard, session(off.jwt, okPayload)),
    ).rejects.toMatchObject({ status: 404 });
    const old = make({
      link: link({ expiresAt: new Date(Date.now() - 1000) }),
    });
    await expect(
      run(old.guard, session(old.jwt, okPayload)),
    ).rejects.toMatchObject({ status: 410 });
    const bumped = make({ link: link({ sessionVersion: 3 }) });
    await expect(
      run(bumped.guard, session(bumped.jwt, okPayload)),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('refuses when the run-as user is gone, disabled or left the workspace', async () => {
    const missing = make({ user: null });
    await expect(
      run(missing.guard, session(missing.jwt, okPayload)),
    ).rejects.toMatchObject({ status: 401 });
    const off = make({ user: { ...MEMBER, status: 0 } });
    await expect(
      run(off.guard, session(off.jwt, okPayload)),
    ).rejects.toMatchObject({ status: 401 });
    const left = make({
      user: { ...MEMBER, userWorkspaces: [{ oid: 2 }] },
    });
    await expect(
      run(left.guard, session(left.jwt, okPayload)),
    ).rejects.toMatchObject({ status: 401 });
    // uid 1 (system admin) may act in any workspace without a membership row
    const sys = make({
      link: link({ runAsUid: 1 }),
      user: {
        id: 1,
        account: 'admin',
        language: 'zh-CN',
        status: 1,
        userWorkspaces: [],
      },
    });
    const { ok, req } = await run(sys.guard, session(sys.jwt, okPayload));
    expect(ok).toBe(true);
    expect(req.user?.id).toBe(1);
  });
});
