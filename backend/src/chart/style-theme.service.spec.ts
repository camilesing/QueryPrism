import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { StyleTheme as Row } from '@prisma/client';
import { RequestContext } from '../common/context/request-context';
import { QuotaExceededError } from '../quota/quota.service';
import type { LlmGenEvent, SerializedMessage } from '../llm/generator.service';
import type { AiModelQuestion } from '../llm/ai-question';
import { StyleThemeService } from './style-theme.service';

const USER = { id: 7, account: 'ada', oid: 3, language: 'en', weight: 0 };
const ADMIN = { ...USER, weight: 1 };
const MSG: SerializedMessage[] = [
  { type: 'system', queryprism_system: false, content: 'sys' },
];

const PORCELAIN = {
  name: '青瓷蓝',
  theme: {
    colors: {
      background: '#F7F2EB',
      text: '#081F5C',
      data: ['#334EAC', '#7096D1'],
    },
    shape: { barRadius: 6 },
  },
};

function asyncFrom<T>(items: readonly T[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<T> => {
      let i = 0;
      return {
        next: () =>
          i >= items.length
            ? Promise.resolve({ done: true as const, value: undefined })
            : Promise.resolve({ done: false as const, value: items[i++] }),
      };
    },
  };
}

function fakeGenerator(text: string | null) {
  const ctxs: AiModelQuestion[] = [];
  const generateStyleTheme = jest.fn((ctx: AiModelQuestion) => {
    ctxs.push(ctx);
    return asyncFrom<LlmGenEvent>([
      { type: 'messages', messages: MSG },
      { type: 'content', delta: 'x'.repeat(5) },
      { type: 'result', data: text === null ? null : { text } },
    ]);
  });
  return { generator: { generateStyleTheme }, ctxs };
}

const row = (p: Partial<Row>): Row => ({
  id: 1,
  oid: 3,
  name: 'blue',
  theme: PORCELAIN.theme,
  prompt: null,
  skills: null,
  createBy: 7,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...p,
});

function make(
  text: string | null,
  prisma: Record<string, any> = {},
  guides = {
    skills: ['lieflat-charts'],
    text: '## Skill: lieflat-charts\nLuminance carries data.',
  },
) {
  const fake = fakeGenerator(text);
  const quota = {
    currentSubject: jest.fn().mockReturnValue({ type: 'user', id: USER.id }),
    reserveChars: jest.fn().mockResolvedValue(undefined),
    chargeChars: jest.fn().mockResolvedValue(undefined),
  };
  const config = { get: jest.fn().mockReturnValue('QueryPrism') };
  const skills = { styleGuides: jest.fn().mockResolvedValue(guides) };
  const service = new StyleThemeService(
    fake.generator as never,
    quota as never,
    prisma as never,
    config as never,
    skills as never,
  );
  return { service, ...fake, quota, skills };
}

const as = (user = USER) =>
  jest.spyOn(RequestContext, 'getUser').mockReturnValue(user);

describe('StyleThemeService.generate', () => {
  let spy: jest.SpyInstance;
  afterEach(() => spy.mockRestore());

  it('returns the theme resolved for every chart type and grounds the prompt in the skill guides', async () => {
    spy = as();
    const { service, generator, ctxs, quota } = make(JSON.stringify(PORCELAIN));
    const out = await service.generate({ instruction: '  青瓷蓝，编辑部感  ' });
    expect(out.name).toBe('青瓷蓝');
    expect(out.theme.colors.data).toEqual(['#334EAC', '#7096D1']);
    expect(out.warnings).toEqual([]);
    expect(out.skills).toEqual(['lieflat-charts']);
    expect(out.resolved_styles.column).toMatchObject({
      palette: ['#334EAC', '#7096D1'],
      radius: 6,
      background: '#F7F2EB',
    });
    expect(out.resolved_styles.table).toEqual({ title: { color: '#081F5C' } });
    expect(generator.generateStyleTheme).toHaveBeenCalledTimes(1);
    const ctx = ctxs[0];
    expect(ctx.styleGuides).toContain('<style_guides>');
    expect(ctx.styleGuides).toContain('Luminance carries data');
    expect(ctx.themeSchema).toContain('colors.background (color) REQUIRED');
    expect(ctx.currentTheme).toBe('');
    expect(ctx.styleRequest).toBe('青瓷蓝，编辑部感');
    expect(quota.reserveChars).toHaveBeenCalled();
    expect(quota.chargeChars).toHaveBeenCalledWith(
      3,
      { type: 'user', id: 7 },
      5,
    );
  });

  it('says so when no skill guide is enabled', async () => {
    spy = as();
    const { service, ctxs } = make(
      JSON.stringify(PORCELAIN),
      {},
      { skills: [], text: '' },
    );
    await service.generate({ instruction: 'x' });
    expect(ctxs[0].styleGuides).toContain('no design guide is loaded');
    expect(ctxs[0].styleGuides).not.toContain('<style_guides>');
  });

  it('merges a refinement onto the base theme: null drops, omitted tokens survive', async () => {
    spy = as();
    const base = {
      colors: {
        background: '#F7F2EB',
        text: '#081F5C',
        hero: '#081F5C',
        data: ['#334EAC'],
      },
      shape: { barRadius: 6 },
      chart: { labels: true },
    };
    const { service, ctxs } = make(
      JSON.stringify({
        name: 'warmer',
        theme: {
          colors: { background: '#F3E9DC', hero: null },
          chart: { gridVisible: false },
        },
      }),
    );
    const out = await service.generate({
      instruction: 'warmer',
      baseTheme: base,
    });
    expect(ctxs[0].currentTheme).toContain('"hero":"#081F5C"');
    expect(out.name).toBe('warmer');
    expect(out.theme.colors.background).toBe('#F3E9DC');
    expect(out.theme.colors.hero).toBeUndefined();
    expect(out.theme.colors.data).toEqual(['#334EAC']);
    expect(out.theme.shape!.barRadius).toBe(6);
    expect(out.theme.chart).toEqual({ labels: true, gridVisible: false });
  });

  it('400s an unusable base theme, an unusable answer; 429 when the budget is spent', async () => {
    spy = as();
    await expect(
      make('{"name":"x","theme":{}}').service.generate({
        instruction: 'x',
        baseTheme: { colors: {} },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      make('no json').service.generate({ instruction: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      make('{"name":"x","theme":{"colors":{"text":"#000"}}}').service.generate({
        instruction: 'x',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const { service, generator } = make('{}');
    generator.generateStyleTheme.mockImplementation(() => {
      throw new QuotaExceededError('spent');
    });
    const err: unknown = await service
      .generate({ instruction: 'x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
  });
});

describe('StyleThemeService.resolve', () => {
  it('normalizes a hand-edited theme and 400s an unusable one', () => {
    const { service } = make(null);
    const out = service.resolve({
      ...PORCELAIN.theme,
      colors: { ...PORCELAIN.theme.colors, bogus: 1 },
    });
    expect(out.theme.colors).toEqual(PORCELAIN.theme.colors);
    expect(out.skills).toEqual([]);
    expect(() => service.resolve({ colors: { text: '#000' } })).toThrow(
      BadRequestException,
    );
  });
});

describe('StyleThemeService saved themes', () => {
  let spy: jest.SpyInstance;
  afterEach(() => spy.mockRestore());

  it('lists the workspace themes and creates a normalized one', async () => {
    spy = as();
    const prisma = {
      styleTheme: {
        findMany: jest.fn().mockResolvedValue([row({})]),
        create: jest
          .fn()
          .mockImplementation((a: { data: Partial<Row> }) =>
            Promise.resolve(row(a.data)),
          ),
      },
    };
    const { service } = make(null, prisma);
    expect(await service.list()).toHaveLength(1);
    expect(prisma.styleTheme.findMany).toHaveBeenCalledWith({
      where: { oid: 3 },
      orderBy: [{ updatedAt: 'desc' }],
    });
    const created = await service.create({
      name: ' 青瓷蓝 ',
      theme: { ...PORCELAIN.theme, junk: 'x' },
      prompt: ' p ',
      skills: ['lieflat-charts'],
    });
    expect(created.name).toBe('青瓷蓝');
    expect(prisma.styleTheme.create).toHaveBeenCalledWith({
      data: {
        oid: 3,
        name: '青瓷蓝',
        theme: PORCELAIN.theme,
        prompt: 'p',
        skills: ['lieflat-charts'],
        createBy: 7,
      },
    });
    await expect(
      service.create({ name: 'x', theme: { colors: {} } }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('lets the creator, a workspace admin or uid 1 write; nobody else; 404 across workspaces', async () => {
    const prisma = {
      styleTheme: {
        findFirst: jest.fn().mockResolvedValue(row({ createBy: 9 })),
        update: jest.fn().mockResolvedValue(row({})),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    const { service } = make(null, prisma);
    spy = as();
    await expect(service.update(1, { name: 'mine' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.remove(1)).rejects.toBeInstanceOf(ForbiddenException);
    spy.mockRestore();
    spy = as(ADMIN);
    await service.update(1, { name: 'ours' });
    expect(prisma.styleTheme.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { name: 'ours', theme: PORCELAIN.theme },
    });
    spy.mockRestore();
    spy = as({ ...USER, id: 1 });
    expect(await service.remove(1)).toEqual({ success: true });
    prisma.styleTheme.findFirst.mockResolvedValue(null);
    await expect(service.update(1, { name: 'x' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('usableTheme normalizes on read and treats an unusable row as missing', async () => {
    const { service } = make(null, {
      styleTheme: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            row({ theme: { ...PORCELAIN.theme, shape: { barRadius: 99 } } }),
          ),
      },
    });
    const got = await service.usableTheme(1, 3);
    // the out-of-range barRadius (99) is clamped, not dropped
    expect(got.theme).toEqual({ ...PORCELAIN.theme, shape: { barRadius: 20 } });
    const broken = make(null, {
      styleTheme: {
        findFirst: jest.fn().mockResolvedValue(row({ theme: { colors: {} } })),
      },
    }).service;
    await expect(broken.usableTheme(1, 3)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
