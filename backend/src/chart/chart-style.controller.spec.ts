import { BadRequestException } from '@nestjs/common';
import { ChartStyleController } from './chart-style.controller';
import { ChartStyleService } from './chart-style.service';

describe('ChartStyleController', () => {
  const restyle = jest
    .fn()
    .mockResolvedValue({ type: 'line', title: 't', style: {} });
  const listPresets = jest.fn().mockResolvedValue([]);
  const service = {
    restyle,
    listPresets,
    createPreset: jest.fn().mockResolvedValue({
      id: 1,
      name: 'a',
      chartType: 'column',
      style: {},
      createBy: 7,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }),
    updatePreset: jest.fn().mockResolvedValue({
      id: 1,
      name: 'a',
      chartType: 'column',
      style: {},
      createBy: 7,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }),
    removePreset: jest.fn().mockResolvedValue({ success: true }),
  } as unknown as ChartStyleService;
  const ctl = new ChartStyleController(service);

  it('restyle forwards the chart as a request and keeps only object rows', async () => {
    const out = await ctl.restyle({
      chart: {
        type: 'line',
        title: '趋势',
        style: { lineWidth: 2 },
        axis: { x: { value: 'd' }, y: [{ value: 'v' }] },
      },
      instruction: 'thicker',
      rows: [{ d: 'a', v: 1 }, ['not', 'an', 'object'], 3],
      model_id: 4,
    });
    expect(out).toEqual({ type: 'line', title: 't', style: {} });
    expect(restyle).toHaveBeenCalledWith(
      {
        type: 'line',
        title: '趋势',
        style: { lineWidth: 2 },
        fields: { x: 'd', y: ['v'], series: undefined },
        rows: [{ d: 'a', v: 1 }],
        instruction: 'thicker',
      },
      4,
    );
    await expect(
      ctl.restyle({ chart: { type: 'radar' }, instruction: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      ctl.restyle({ chart: { title: 'no type' }, instruction: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('schema exposes the whitelist of one chart type', () => {
    const line = ctl.schema('line') as {
      type: string;
      properties: Array<{ path: string }>;
    };
    expect(line.type).toBe('line');
    expect(line.properties.map((p) => p.path)).toContain('lineWidth');
    expect(line.properties.map((p) => p.path)).not.toContain('radius');
    expect((ctl.schema(undefined) as { type: string }).type).toBe('column');
    expect(() => ctl.schema('radar')).toThrow(BadRequestException);
  });

  it('presets delegate to the service; a non-integer id is a 400', async () => {
    await ctl.presets('pie');
    expect(listPresets).toHaveBeenCalledWith('pie');
    const saved = await ctl.savePreset({
      name: 'a',
      chart_type: 'column',
      style: { radius: 2 },
    });
    expect(saved).toMatchObject({
      id: 1,
      chart_type: 'column',
      can_write: false,
    });
    expect(await ctl.updatePreset({ id: 1, name: 'b' })).toMatchObject({
      id: 1,
    });
    expect(await ctl.removePreset('1')).toEqual({ success: true });
    await expect(ctl.removePreset('abc')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
