import * as bcrypt from 'bcryptjs';
import { JwtService } from '@nestjs/jwt';
import { RequestContext } from '../common/context/request-context';
import { DashboardEmbedService } from './dashboard-embed.service';
import {
  EMBED_CONTENT_MAX_REQUESTS,
  EMBED_PURPOSE,
  embedSigningSecret,
} from './dashboard-embed-policy';

const ADMIN = { id: 7, account: 'ada', oid: 3, language: 'en', weight: 1 };
const JWT_SECRET = 'unit-jwt-secret';
const PASSWORD = 'secret1';
// cost 4 keeps the spec fast; the service itself always hashes with cost 10
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);
const TOKEN = 'T'.repeat(32);

function link(partial: Record<string, unknown> = {}) {
  return {
    id: 11,
    oid: 3,
    dashboardId: 9,
    name: 'q4',
    token: TOKEN,
    passwordHash: null,
    domain: null,
    expiresAt: null,
    status: 'active',
    runAsUid: 7,
    sessionVersion: 0,
    createBy: 7,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...partial,
  };
}

const DASH = {
  id: 9,
  name: 'sales',
  pid: null,
  oid: 3,
  level: 0,
  nodeType: 'leaf',
  type: null,
  canvasStyleData: { background: '#fff' },
  componentData: [{ id: 'c1' }],
  canvasViewInfo: { c1: { x: 1, y: 1 } },
  mobileLayout: null,
  filters: [
    {
      name: 'region',
      label: 'R',
      type: 'enum',
      optionSql: { datasource: 4, sql: 'SELECT 1' },
    },
  ],
  resolvedParams: { region: 'east' },
  status: 'active',
  version: 1,
  contentId: null,
  createBy: 7,
  updateBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function make(options: { stored?: ReturnType<typeof link> | null } = {}) {
  const prisma = {
    coreDashboard: { findFirst: jest.fn().mockResolvedValue({ id: 9 }) },
    dashboardEmbed: {
      findMany: jest.fn().mockResolvedValue([link()]),
      findFirst: jest.fn().mockResolvedValue(link()),
      findUnique: jest
        .fn()
        .mockResolvedValue(
          options.stored === undefined ? link() : options.stored,
        ),
      create: jest
        .fn()
        .mockImplementation((args: { data: Record<string, unknown> }) =>
          Promise.resolve(link(args.data)),
        ),
      update: jest
        .fn()
        .mockImplementation((args: { data: Record<string, unknown> }) =>
          Promise.resolve(link(args.data)),
        ),
      delete: jest.fn().mockResolvedValue({}),
    },
  };
  const jwt = new JwtService();
  const dashboard = {
    loadEmbedded: jest.fn().mockResolvedValue(DASH),
    queryEmbedded: jest.fn().mockResolvedValue({
      views: {
        ok: { status: 'success', message: '', data: { data: [{ v: 1 }] } },
        bad: {
          status: 'failed',
          message: 'relation "t" does not exist',
          data: { data: [] },
        },
      },
      params: { region: 'east' },
    }),
    filterOptionsEmbedded: jest
      .fn()
      .mockResolvedValue([{ label: 'E', value: 'east' }]),
  };
  const service = new DashboardEmbedService(
    prisma as never,
    jwt,
    { get: () => JWT_SECRET } as never,
    dashboard as never,
  );
  return { prisma, jwt, dashboard, service };
}

function as(user = ADMIN) {
  return jest.spyOn(RequestContext, 'getUser').mockReturnValue(user);
}

describe('DashboardEmbedService (management)', () => {
  let spy: jest.SpyInstance;
  afterEach(() => spy.mockRestore());

  it('creates a link of a leaf dashboard of the workspace: hashed password, normalized whitelist, run-as the caller', async () => {
    spy = as();
    const { service, prisma } = make();
    const expires = new Date(Date.now() + 86_400_000);
    const out = await service.create({
      dashboard_id: 9,
      name: '  q4 board ',
      password: PASSWORD,
      domain: 'https://Host.Example.com, http://localhost:5173/',
      expires_at: expires.toISOString(),
    });
    expect(out.id).toBe(11);
    expect(prisma.coreDashboard.findFirst).toHaveBeenCalledWith({
      where: { id: 9, oid: 3, nodeType: 'leaf' },
      select: { id: true },
    });
    const data = prisma.dashboardEmbed.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      oid: 3,
      dashboardId: 9,
      name: 'q4 board',
      domain: 'https://host.example.com, http://localhost:5173',
      runAsUid: 7,
      createBy: 7,
    });
    expect(data.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(data.passwordHash).not.toBe(PASSWORD);
    expect(await bcrypt.compare(PASSWORD, String(data.passwordHash))).toBe(
      true,
    );
    expect((data.expiresAt as Date).getTime()).toBe(expires.getTime());
  });

  it('refuses a dashboard outside the workspace (or a folder), a bad whitelist and a past expiry', async () => {
    spy = as();
    const { service, prisma } = make();
    prisma.coreDashboard.findFirst.mockResolvedValue(null);
    await expect(
      service.create({ dashboard_id: 9, name: 'x' }),
    ).rejects.toMatchObject({ status: 404 });
    const other = make();
    await expect(
      other.service.create({
        dashboard_id: 9,
        name: 'x',
        domain: 'https://example.com/path',
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      other.service.create({
        dashboard_id: 9,
        name: 'x',
        expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(other.prisma.dashboardEmbed.create).not.toHaveBeenCalled();
  });

  it('refuses a password that is too short once trimmed, instead of publishing an open link', async () => {
    spy = as();
    const { service, prisma } = make();
    // passes the DTO\'s MinLength(4), but trims to three characters
    await expect(
      service.create({ dashboard_id: 9, name: 'x', password: ' a b ' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.create({ dashboard_id: 9, name: 'x', password: '    ' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(prisma.dashboardEmbed.create).not.toHaveBeenCalled();
    // an absent password is still a valid open link
    const open = await service.create({ dashboard_id: 9, name: 'x' });
    expect(open.passwordHash).toBeNull();
  });

  it('update: credential / reach changes re-version the link, a rename does not', async () => {
    spy = as();
    const { service, prisma } = make();
    await service.update(11, { id: 11, name: 'renamed' });
    expect(prisma.dashboardEmbed.update).toHaveBeenLastCalledWith({
      where: { id: 11 },
      data: { name: 'renamed' },
    });

    await service.update(11, { id: 11, password: 'new-pass-1' });
    const redata = prisma.dashboardEmbed.update.mock.calls[1][0].data;
    expect(redata.sessionVersion).toEqual({ increment: 1 });
    expect(
      await bcrypt.compare('new-pass-1', String(redata.passwordHash)),
    ).toBe(true);

    await service.update(11, {
      id: 11,
      clear_password: true,
      expires_at: null,
    });
    expect(prisma.dashboardEmbed.update).toHaveBeenLastCalledWith({
      where: { id: 11 },
      data: {
        passwordHash: null,
        expiresAt: null,
        sessionVersion: { increment: 1 },
      },
    });

    await service.update(11, { id: 11, status: 'disabled', domain: '' });
    expect(prisma.dashboardEmbed.update.mock.calls[3][0].data).toMatchObject({
      status: 'disabled',
      domain: null,
      sessionVersion: { increment: 1 },
    });

    await expect(
      service.update(11, { id: 11, password: 'abc' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.update(11, { id: 11, domain: 'javascript:alert(1)' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('a link of another workspace is a 404 that deletes nothing', async () => {
    spy = as();
    const { service, prisma } = make();
    prisma.dashboardEmbed.findFirst.mockResolvedValue(null);
    await expect(service.remove(11)).rejects.toMatchObject({ status: 404 });
    await expect(
      service.update(11, { id: 11, name: 'x' }),
    ).rejects.toMatchObject({
      status: 404,
    });
    expect(prisma.dashboardEmbed.delete).not.toHaveBeenCalled();
    expect(prisma.dashboardEmbed.update).not.toHaveBeenCalled();
  });

  it('lists the links of one dashboard after proving the dashboard is local', async () => {
    spy = as();
    const { service, prisma } = make();
    expect(await service.list(9)).toEqual([link()]);
    expect(prisma.dashboardEmbed.findMany).toHaveBeenCalledWith({
      where: { oid: 3, dashboardId: 9 },
      orderBy: { createdAt: 'desc' },
    });
  });
});

describe('DashboardEmbedService (public link surface)', () => {
  let spy: jest.SpyInstance;
  afterEach(() => spy.mockRestore());

  it('info describes an active link and hides unknown / expired ones', async () => {
    spy = as();
    const ok = make({ stored: link({ passwordHash: PASSWORD_HASH }) });
    expect(await ok.service.info(TOKEN)).toEqual({
      state: 'active',
      name: 'q4',
      has_password: true,
    });
    const gone = make({ stored: null });
    await expect(gone.service.info('x')).rejects.toMatchObject({ status: 404 });
    const old = make({ stored: link({ expiresAt: new Date(Date.now() - 1) }) });
    await expect(old.service.info(TOKEN)).rejects.toMatchObject({
      status: 410,
    });
    const off = make({ stored: link({ status: 'disabled' }) });
    await expect(off.service.info(TOKEN)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('issues a purpose-bound 12h session for a link without a password', async () => {
    spy = as();
    const { service, jwt } = make();
    const before = Date.now();
    const out = await service.createSession(TOKEN, undefined);
    const payload = jwt.verify(out.access_token, {
      secret: embedSigningSecret(JWT_SECRET),
    });
    expect(payload).toMatchObject({
      purpose: EMBED_PURPOSE,
      embed_id: 11,
      ver: 0,
    });
    expect(out.expires_at).toBeGreaterThanOrEqual(before + 12 * 3_600_000);
    expect(out.expires_at).toBeLessThanOrEqual(Date.now() + 12 * 3_600_000);
    // the session never outlives the link
    const soon = make({
      stored: link({ expiresAt: new Date(Date.now() + 60_000) }),
    });
    const short = await soon.service.createSession(TOKEN, undefined);
    expect(short.expires_at).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it('checks the password and locks the link after ten wrong attempts', async () => {
    spy = as();
    const { service } = make({ stored: link({ passwordHash: PASSWORD_HASH }) });
    await expect(service.createSession(TOKEN, undefined)).rejects.toMatchObject(
      {
        status: 401,
      },
    );
    // the missing password above was failure #1; nine more wrong ones lock it
    for (let i = 0; i < 9; i++) {
      await expect(service.createSession(TOKEN, 'wrong')).rejects.toMatchObject(
        {
          status: 401,
        },
      );
    }
    await expect(service.createSession(TOKEN, 'wrong')).rejects.toMatchObject({
      status: 429,
    });
    // …even for the right password
    await expect(service.createSession(TOKEN, PASSWORD)).rejects.toMatchObject({
      status: 429,
    });
    const fresh = make({ stored: link({ passwordHash: PASSWORD_HASH }) });
    const ok = await fresh.service.createSession(TOKEN, PASSWORD);
    expect(typeof ok.access_token).toBe('string');
  });

  it('content is the dashboard of the session link only, refreshed, with the whitelist', async () => {
    spy = as();
    const { service, dashboard } = make();
    const out = await service.content(
      link({ domain: 'https://a.com, https://b.com' }),
      TOKEN,
    );
    expect(dashboard.loadEmbedded).toHaveBeenCalledWith(9, 3);
    expect(out).toMatchObject({
      id: 9,
      name: 'sales',
      allowed_origins: ['https://a.com', 'https://b.com'],
      expires_at: null,
      resolved_params: { region: 'east' },
    });
    expect(JSON.parse(out.component_data)).toEqual([{ id: 'c1' }]);
    expect(JSON.parse(out.canvas_view_info)).toEqual({ c1: { x: 1, y: 1 } });
    // the filter definitions reach the page without their option SQL — a
    // dynamic enum is flagged so the page knows to fetch its options
    expect(JSON.parse(out.filters)).toEqual([
      { name: 'region', label: 'R', type: 'enum', dynamic: true },
    ]);
    expect(Object.keys(out).sort()).toEqual(
      [
        'allowed_origins',
        'canvas_style_data',
        'canvas_view_info',
        'component_data',
        'expires_at',
        'filters',
        'id',
        'name',
        'resolved_params',
      ].sort(),
    );

    // a session of link A cannot read the content of link B
    const other = make();
    await expect(
      other.service.content(link(), 'Z'.repeat(32)),
    ).rejects.toMatchObject({
      status: 404,
    });
    expect(other.dashboard.loadEmbedded).not.toHaveBeenCalled();
    const dead = make();
    await expect(
      dead.service.content(link({ status: 'disabled' }), TOKEN),
    ).rejects.toMatchObject({ status: 404 });
    expect(dead.dashboard.loadEmbedded).not.toHaveBeenCalled();
  });

  it('query re-queries the link dashboard with the values, hides a failed view reason, and shares the content budget', async () => {
    spy = as();
    const { service, dashboard } = make();
    const out = await service.query(link(), TOKEN, {
      params: { region: 'east' },
      component_ids: ['ok', 'bad'],
    });
    expect(dashboard.queryEmbedded).toHaveBeenCalledWith(
      9,
      3,
      { region: 'east' },
      ['ok', 'bad'],
    );
    expect(out.views.ok).toEqual({
      status: 'success',
      message: '',
      data: { data: [{ v: 1 }] },
    });
    expect(out.views.bad.status).toBe('failed');
    expect(out.views.bad.message).not.toContain('relation');
    expect(out.views.bad.message.length).toBeGreaterThan(0);
    expect(out.params).toEqual({ region: 'east' });
    // another link's session token in the path → 404, nothing queried
    const other = make();
    await expect(
      other.service.query(link(), 'Z'.repeat(32), { params: {} }),
    ).rejects.toMatchObject({ status: 404 });
    expect(other.dashboard.queryEmbedded).not.toHaveBeenCalled();
    // the budget is shared with content reads
    const limited = make();
    for (let i = 0; i < EMBED_CONTENT_MAX_REQUESTS; i++) {
      await limited.service.content(link(), TOKEN);
    }
    await expect(
      limited.service.query(link(), TOKEN, { params: {} }),
    ).rejects.toMatchObject({ status: 429 });
    expect(limited.dashboard.queryEmbedded).not.toHaveBeenCalled();
  });

  it('filterOptions resolves one enum filter of the link dashboard', async () => {
    spy = as();
    const { service, dashboard } = make();
    expect(await service.filterOptions(link(), TOKEN, 'region')).toEqual([
      { label: 'E', value: 'east' },
    ]);
    expect(dashboard.filterOptionsEmbedded).toHaveBeenCalledWith(
      9,
      3,
      'region',
    );
    const other = make();
    await expect(
      other.service.filterOptions(link(), 'Z'.repeat(32), 'region'),
    ).rejects.toMatchObject({
      status: 404,
    });
    expect(other.dashboard.filterOptionsEmbedded).not.toHaveBeenCalled();
  });

  it('content is rate-limited per link: the budget a minute, then 429 without touching the dashboard', async () => {
    spy = as();
    const { service, dashboard } = make();
    for (let i = 0; i < EMBED_CONTENT_MAX_REQUESTS; i++) {
      await service.content(link(), TOKEN);
    }
    expect(dashboard.loadEmbedded).toHaveBeenCalledTimes(
      EMBED_CONTENT_MAX_REQUESTS,
    );
    await expect(service.content(link(), TOKEN)).rejects.toMatchObject({
      status: 429,
    });
    expect(dashboard.loadEmbedded).toHaveBeenCalledTimes(
      EMBED_CONTENT_MAX_REQUESTS,
    );
    // the budget is per link, not per process: another link still reads
    const otherToken = 'U'.repeat(32);
    const other = await service.content(
      link({ id: 12, token: otherToken }),
      otherToken,
    );
    expect(other.id).toBe(9);
    expect(dashboard.loadEmbedded).toHaveBeenCalledTimes(
      EMBED_CONTENT_MAX_REQUESTS + 1,
    );
  });
});
