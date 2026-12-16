import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { RequestContext } from '../common/context/request-context';
import { ChatRecordStyleService } from './chat-record-style.service';
import { ChartStyleService } from '../chart/chart-style.service';
import { normalizeChartStyle } from '../chart/chart-style';
import { asPrisma, createPrismaMock } from '../testing/prisma-mock';

const USER = { id: 7, account: 'ada', oid: 3, language: 'en' };
const CHART = {
  type: 'column',
  title: '月度销量',
  axis: {
    x: { name: '月', value: 'month' },
    y: [{ name: '销量', value: 'sales' }],
  },
  style: { radius: 8 },
};

function make(record: unknown = {}) {
  const prisma = createPrismaMock({ chatRecord: ['findFirst', 'update'] });
  prisma.chatRecord.findFirst.mockResolvedValue({
    id: 100,
    chart: CHART,
    chartType: 'column',
    sqlExecResult: {
      columns: ['month', 'sales', 'note'],
      rows: [
        ['2026-01', 12, 'secret'],
        ['2026-02', 8, 'x'],
      ],
    },
    ...record,
  });
  prisma.chatRecord.update.mockResolvedValue({});
  const chartStyle = {
    restyle: jest.fn().mockResolvedValue({
      type: 'line',
      title: '月度销量',
      style: { lineWidth: 3 },
    }),
    // the real (pure) outcome folding — no model, no prisma needed
    applyOutcome: ChartStyleService.prototype.applyOutcome,
    validateStyle: (style: unknown, type: string) =>
      normalizeChartStyle(style, type as never),
  };
  const themes = {
    usableTheme: jest.fn().mockResolvedValue({
      id: 5,
      theme: {
        colors: {
          background: '#F7F2EB',
          text: '#081F5C',
          data: ['#334EAC', '#7096D1'],
        },
        shape: { barRadius: 6 },
        chart: { labels: true },
      },
    }),
  };
  return {
    prisma,
    chartStyle,
    themes,
    service: new ChatRecordStyleService(
      asPrisma(prisma),
      chartStyle as never,
      themes as never,
    ),
  };
}

describe('ChatRecordStyleService', () => {
  let spy: jest.SpyInstance;
  afterEach(() => spy.mockRestore());

  it("restyles through ChartStyleService with the record's own rows and persists the chart", async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(USER);
    const { service, prisma, chartStyle } = make();
    const out = await service.submit(100, {
      instruction: ' 换成折线 ',
      model_id: 2,
    });
    expect(prisma.chatRecord.findFirst).toHaveBeenCalledWith({
      where: { id: 100, oid: 3, OR: [{ createBy: 7 }, { createBy: null }] },
      select: { id: true, chart: true, chartType: true, sqlExecResult: true },
    });
    expect(chartStyle.restyle).toHaveBeenCalledWith(
      {
        type: 'column',
        title: '月度销量',
        style: { radius: 8 },
        fields: { x: 'month', y: ['sales'], series: undefined },
        // the column-aligned result rows become field-keyed objects
        rows: [
          { month: '2026-01', sales: 12, note: 'secret' },
          { month: '2026-02', sales: 8, note: 'x' },
        ],
        instruction: ' 换成折线 ',
      },
      2,
    );
    expect(prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        chart: { ...CHART, type: 'line', style: { lineWidth: 3 } },
        chartType: 'line',
      },
    });
    expect(out).toEqual({
      chart: { ...CHART, type: 'line', style: { lineWidth: 3 } },
    });
  });

  it('applies a known style as a replacement and switches the type inside the family', async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(USER);
    const { service, prisma, chartStyle } = make();
    await service.submit(100, {
      style: { palette: ['#2563eb'] },
      type: 'bar',
      title: ' 新标题 ',
    });
    expect(chartStyle.restyle).not.toHaveBeenCalled();
    expect(prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        // radius (not in the new style) is gone: apply replaces the style
        chart: {
          ...CHART,
          type: 'bar',
          title: '新标题',
          style: { palette: ['#2563EB'] },
        },
        chartType: 'bar',
      },
    });
    await expect(service.submit(100, { type: 'pie' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    // only a title: the current style is kept
    await service.submit(100, { title: '只改标题' });
    expect(prisma.chatRecord.update).toHaveBeenLastCalledWith({
      where: { id: 100 },
      data: {
        chart: { ...CHART, title: '只改标题' },
        chartType: 'column',
      },
    });
  });

  it('a sent title replaces the current one — an empty one clears it', async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(USER);
    const { service, prisma } = make();
    await service.submit(100, { title: '  ' });
    expect(prisma.chatRecord.update).toHaveBeenLastCalledWith({
      where: { id: 100 },
      data: { chart: { ...CHART, title: '' }, chartType: 'column' },
    });
    // an absent title keeps the current one — also when it is empty
    const bare = make({ chart: { ...CHART, title: '' } });
    await bare.service.submit(100, { style: { radius: 2 } });
    expect(bare.prisma.chatRecord.update).toHaveBeenLastCalledWith({
      where: { id: 100 },
      data: {
        chart: { ...CHART, title: '', style: { radius: 2 } },
        chartType: 'column',
      },
    });
  });

  it('applies a saved theme resolved for the chart type, scoped to the workspace', async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(USER);
    const { service, prisma, themes } = make();
    await service.submit(100, { theme_id: 5 });
    expect(themes.usableTheme).toHaveBeenCalledWith(5, 3);
    expect(prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: {
        // the saved theme (already normalized by StyleThemeService) mapped
        // onto a column chart; the old radius 8 is replaced, not merged
        chart: {
          ...CHART,
          style: {
            palette: ['#334EAC', '#7096D1'],
            background: '#F7F2EB',
            label: { enabled: true, color: '#081F5C' },
            axis: { labelColor: '#081F5C' },
            title: { color: '#081F5C' },
            radius: 6,
          },
        },
        chartType: 'column',
      },
    });
    themes.usableTheme.mockRejectedValue(new NotFoundException());
    await expect(service.submit(100, { theme_id: 5 })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses a theme together with a style', async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(USER);
    const { service, prisma } = make();
    await expect(
      service.submit(100, { theme_id: 5, style: { radius: 1 } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.chatRecord.update).not.toHaveBeenCalled();
  });

  it('refuses a body that carries both an instruction and a style, or neither', async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(USER);
    const { service, prisma } = make();
    await expect(
      service.submit(100, { instruction: 'x', style: { radius: 1 } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.submit(100, {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.chatRecord.update).not.toHaveBeenCalled();
  });

  it('a record of another workspace or user is a 404 that writes nothing', async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(USER);
    const { service, prisma } = make();
    prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(
      service.submit(100, { instruction: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.chatRecord.update).not.toHaveBeenCalled();
    spy.mockReturnValue(undefined);
    await expect(
      service.submit(100, { instruction: 'x' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rebuilds a legacy field-mapping chart before restyling it', async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(USER);
    const { service, chartStyle } = make({
      chart: { xField: 'month', yField: 'sales' },
    });
    await service.submit(100, { instruction: 'blue' });
    expect(chartStyle.restyle).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'column',
        fields: { x: 'month', y: ['sales'], series: undefined },
      }),
      undefined,
    );
  });
});
