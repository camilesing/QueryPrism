import { BadRequestException } from '@nestjs/common';
import {
  DashboardEmbedController,
  DashboardEmbedPublicController,
} from './dashboard-embed.controller';
import type { DashboardEmbedService } from './dashboard-embed.service';

const link = {
  id: 11,
  oid: 3,
  dashboardId: 9,
  name: 'q4',
  token: 'T'.repeat(32),
  passwordHash: '$2a$10$hash',
  domain: 'https://a.com, http://localhost:5173',
  expiresAt: new Date('2027-01-01T00:00:00Z'),
  status: 'active',
  runAsUid: 7,
  sessionVersion: 0,
  createBy: 7,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

describe('DashboardEmbedController', () => {
  const embeds = {
    list: jest.fn().mockResolvedValue([link]),
    create: jest.fn().mockResolvedValue(link),
    update: jest.fn().mockResolvedValue({ ...link, name: 'renamed' }),
    remove: jest.fn().mockResolvedValue({ success: true }),
  };
  const ctl = new DashboardEmbedController(
    embeds as unknown as DashboardEmbedService,
  );

  it('maps a link to the management shape and never leaks the hash', async () => {
    const out = (await ctl.list({ dashboard_id: 9 }))[0];
    expect(out).toEqual({
      id: 11,
      dashboard_id: 9,
      name: 'q4',
      token: 'T'.repeat(32),
      has_password: true,
      domain: ['https://a.com', 'http://localhost:5173'],
      expires_at: new Date('2027-01-01T00:00:00Z').getTime(),
      status: 'active',
      state: 'active',
      create_by: 7,
      create_time: 0,
      update_time: 0,
    });
    expect(JSON.stringify(out)).not.toContain('passwordHash');
    await ctl.update({ id: 11, name: 'renamed' });
    expect(embeds.update).toHaveBeenCalledWith(11, { id: 11, name: 'renamed' });
    expect((await ctl.update({ id: 11 })).name).toBe('renamed');
  });

  it('refuses a non-integer id before touching the service', async () => {
    await expect(ctl.remove('abc')).rejects.toBeInstanceOf(BadRequestException);
    expect(embeds.remove).not.toHaveBeenCalled();
    expect(await ctl.remove('11')).toEqual({ success: true });
  });
});

describe('DashboardEmbedPublicController', () => {
  const embeds = {
    info: jest
      .fn()
      .mockResolvedValue({ state: 'active', name: 'q4', has_password: true }),
    createSession: jest
      .fn()
      .mockResolvedValue({ access_token: 'jwt', expires_at: 1 }),
    content: jest.fn().mockReturnValue({ id: 9 }),
    query: jest.fn().mockReturnValue({ views: {}, params: {} }),
    filterOptions: jest.fn().mockResolvedValue([]),
  };
  const ctl = new DashboardEmbedPublicController(
    embeds as unknown as DashboardEmbedService,
  );

  it('info / session / content delegate with the path token', async () => {
    const token = 'T'.repeat(32);
    expect(await ctl.info(token)).toMatchObject({ has_password: true });
    expect(await ctl.session(token, { password: 'pw' })).toEqual({
      access_token: 'jwt',
      expires_at: 1,
    });
    expect(embeds.createSession).toHaveBeenCalledWith(token, 'pw');
    const req = { embed: link };
    await ctl.content(token, req as never);
    // the link comes from the guard (req.embed); the path token is checked against it
    expect(embeds.content).toHaveBeenCalledWith(link, token);
    await ctl.query(token, req as never, { params: { region: 'east' } });
    expect(embeds.query).toHaveBeenCalledWith(link, token, {
      params: { region: 'east' },
    });
    await ctl.filterOptions(token, req as never, { name: 'region' });
    expect(embeds.filterOptions).toHaveBeenCalledWith(link, token, 'region');
  });
});
