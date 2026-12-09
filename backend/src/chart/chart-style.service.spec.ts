import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { RequestContext } from '../common/context/request-context';
import { QuotaExceededError } from '../quota/quota.service';
import type { LlmGenEvent, SerializedMessage } from '../llm/generator.service';
import type { AiModelQuestion } from '../llm/ai-question';
import { ChartStyleService } from './chart-style.service';
import type { ChartStylePreset } from '@prisma/client';

const USER = { id: 7, account: 'ada', oid: 3, language: 'en', weight: 0 };

const MSG: SerializedMessage[] = [
  { type: 'system', queryprism_system: false, content: 'sys' },
];

// Object-form async iterable so ESLint's require-await stays quiet (no
// `async function*` without await) — the chat.e2e-spec pattern.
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

/** A generator double answering `text` (null = no parseable answer). */
function fakeGenerator(text: string | null) {
  const ctxs: AiModelQuestion[] = [];
  const restyleChart = jest.fn((ctx: AiModelQuestion) => {
    ctxs.push(ctx);
    return asyncFrom<LlmGenEvent>([
      { type: 'messages', messages: MSG },
      { type: 'content', delta: 'x'.repeat(5) },
      { type: 'result', data: text === null ? null : { text } },
    ]);
  });
  return { generator: { restyleChart }, ctxs };
}

function makeService(text: string | null, prisma: Record<string, any> = {}) {
  const fake = fakeGenerator(text);
  const quota = {
    currentSubject: jest.fn().mockReturnValue({ type: 'user', id: USER.id }),
    reserveChars: jest.fn().mockResolvedValue(undefined),
    chargeChars: jest.fn().mockResolvedValue(undefined),
  };
  const config = { get: jest.fn().mockReturnValue('QueryPrism') };
  const service = new ChartStyleService(
    fake.generator as never,
    quota as never,
    prisma as never,
    config as never,
  );
  return { service, ...fake, quota };
}

function as(user = USER) {
  return jest.spyOn(RequestContext, 'getUser').mockReturnValue(user);
}

const preset = (p: Partial<ChartStylePreset>): ChartStylePreset => ({
  id: 1,
  oid: 3,
  name: 'blue',
  chartType: 'column',
  style: { palette: ['#2563EB'] },
  createBy: 7,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...p,
});

describe('ChartStyleService.restyle', () => {
  let spy: jest.SpyInstance;
  afterEach(() => spy.mockRestore());

  const REQ = {
    type: 'column',
    title: '销量',
    style: { radius: 8 },
    fields: { x: 'month', y: ['sales'] },
    rows: [
      { month: '2026-01', sales: 3 },
      { month: '2026-02', secret: 1 },
    ],
    instruction: '  make it blue  ',
  };

  it('returns the parsed outcome and hands the model a fenced, bounded context', async () => {
    spy = as();
    const { service, generator, ctxs, quota } = makeService(
      '{"style":{"palette":["#2563eb"],"radius":null}}',
    );
    const out = await service.restyle(REQ);
    expect(out).toEqual({
      type: 'column',
      title: '销量',
      style: { palette: ['#2563EB'] },
    });
    expect(generator.restyleChart).toHaveBeenCalledTimes(1);
    const ctx = ctxs[0];
    // the brief + rows are fenced; the rows are cut to the bound fields
    expect(ctx.chartContext).toContain('<chart>');
    expect(ctx.chartContext).toContain('"fields":{"x":"month","y":["sales"]}');
    expect(ctx.chartSampleRows).toContain('<chart_sample_rows>');
    expect(ctx.chartSampleRows).not.toContain('secret');
    expect(ctx.styleSchema).toContain('- radius (number 0-20 px)');
    expect(ctx.styleSchema).toContain('current: 8');
    expect(ctx.currentStyle).toBe('{"radius":8}');
    expect(ctx.typeOptions).toBe('bar, column, line');
    expect(ctx.styleRequest).toBe('make it blue');
    expect(ctx.lang).toBe('en');
    // the round is charged: the prompt is reserved, the output added
    expect(quota.reserveChars).toHaveBeenCalledWith(
      3,
      { type: 'user', id: 7 },
      3,
    );
    expect(quota.chargeChars).toHaveBeenCalledWith(
      3,
      { type: 'user', id: 7 },
      5,
    );
  });

  it('maps an unusable answer to 400 and an exhausted budget to 429', async () => {
    spy = as();
    const bad = makeService('not json at all');
    await expect(bad.service.restyle(REQ)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    const none = makeService(null);
    await expect(none.service.restyle(REQ)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    const quota = makeService('{"style":{"radius":2}}');
    quota.quota.reserveChars.mockRejectedValue(new QuotaExceededError(1000));
    const err: unknown = await quota.service
      .restyle(REQ)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
  });

  it('refuses a type that cannot be restyled before calling the model', async () => {
    spy = as();
    const { service, generator } = makeService('{"style":{}}');
    await expect(
      service.restyle({ ...REQ, type: 'radar' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(generator.restyleChart).not.toHaveBeenCalled();
  });

  it('applyOutcome writes the style onto the chart object and keeps the bindings', () => {
    const { service } = makeService(null);
    const chart = {
      type: 'column',
      title: 'old',
      axis: { x: { value: 'm' } },
      style: { radius: 4 },
    };
    const out = service.applyOutcome(chart, {
      type: 'line',
      title: 'new',
      style: { lineWidth: 2 },
    });
    expect(out.chart).toEqual({
      type: 'line',
      title: 'new',
      axis: { x: { value: 'm' } },
      style: { lineWidth: 2 },
    });
    // an empty style is not stored
    expect(
      service.applyOutcome(chart, { type: 'column', title: 'old', style: {} })
        .chart,
    ).not.toHaveProperty('style');
    expect(service.validateStyle({ radius: 99 }, 'column')).toEqual({
      radius: 20,
    });
    expect(service.mergeStyle({ radius: 2 }, { radius: null }, 'bar')).toEqual(
      {},
    );
    expect(() => service.validateStyle({}, 'radar')).toThrow(
      BadRequestException,
    );
    expect(service.typeOptions('pie')).toEqual(['pie']);
    expect(service.typeOptions('radar')).toEqual([]);
  });
});

describe('ChartStyleService presets', () => {
  let spy: jest.SpyInstance;
  afterEach(() => spy.mockRestore());

  function makePresetService() {
    const prisma = {
      chartStylePreset: {
        findMany: jest.fn().mockResolvedValue([preset({})]),
        findFirst: jest.fn().mockResolvedValue(preset({})),
        create: jest.fn().mockResolvedValue(preset({})),
        update: jest.fn().mockResolvedValue(preset({})),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    return { prisma, service: makeService(null, prisma).service };
  }

  it('lists the workspace presets, optionally narrowed by chart type', async () => {
    spy = as();
    const { service, prisma } = makePresetService();
    expect(await service.listPresets()).toEqual([preset({})]);
    expect(prisma.chartStylePreset.findMany).toHaveBeenCalledWith({
      where: { oid: 3 },
      orderBy: [{ chartType: 'asc' }, { updatedAt: 'desc' }],
    });
    await service.listPresets(' Line ');
    expect(prisma.chartStylePreset.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { oid: 3, chartType: 'line' } }),
    );
    await expect(service.listPresets('radar')).rejects.toMatchObject({
      status: 400,
    });
  });

  it('creates a preset with the normalized style under the caller', async () => {
    spy = as();
    const { service, prisma } = makePresetService();
    await service.createPreset({
      name: '  blue  ',
      chart_type: 'column',
      style: { palette: ['#2563eb'], lineWidth: 9, bogus: 1 },
    });
    expect(prisma.chartStylePreset.create).toHaveBeenCalledWith({
      data: {
        oid: 3,
        name: 'blue',
        chartType: 'column',
        style: { palette: ['#2563EB'] },
        createBy: 7,
      },
    });
    await expect(
      service.createPreset({
        name: 'x',
        chart_type: 'column',
        style: { bogus: 1 },
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('lets only the creator, a workspace admin or uid 1 change or delete a preset', async () => {
    spy = as({ ...USER, id: 8 });
    const other = makePresetService();
    await expect(other.service.removePreset(1)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      other.service.updatePreset(1, { name: 'mine' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    spy = as({ ...USER, id: 8, weight: 1 });
    const admin = makePresetService();
    await admin.service.updatePreset(1, { style: { radius: 6 } });
    expect(admin.prisma.chartStylePreset.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { name: 'blue', chartType: 'column', style: { radius: 6 } },
    });
    expect(await admin.service.removePreset(1)).toEqual({ success: true });

    spy = as({ ...USER, id: 1 });
    expect(await makePresetService().service.removePreset(1)).toEqual({
      success: true,
    });
  });

  it('a preset of another workspace is a 404', async () => {
    spy = as();
    const { service, prisma } = makePresetService();
    prisma.chartStylePreset.findFirst.mockResolvedValue(null);
    await expect(service.removePreset(99)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.chartStylePreset.delete).not.toHaveBeenCalled();
  });
});
