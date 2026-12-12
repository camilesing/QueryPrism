// ChatRecordStyleService — restyle the chart of ONE chat record and persist
// it on `ChatRecord.chart` (the chart object's `style` member), so the look
// survives a reload. Scoped exactly like the record itself (the caller's
// workspace + own records — the ChatFeedbackService rule); a record of another
// workspace is a 404. The LLM round is delegated to ChartStyleService
// (quota-charged there); the sample rows come from the record's persisted
// sqlExecResult, never from the client.
//
// Known limitations: the restyle writes no ChatLog row (it is not a pipeline
// step, so the execution details do not list it); a legacy record whose chart
// predates the chart-object contract is rebuilt from its chartType + result
// columns first, exactly as chat-snake-mapper does on read.
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ChatRecord } from '@prisma/client';
import { RequestContext } from '../common/context/request-context';
import { tr } from '../common/i18n/translate';
import { PrismaService } from '../database/prisma.service';
import type { ChartRecordStyleDto } from '../common/dtos/chart-style.dto';
import { buildQueryPrismChartObject } from '../chart/chart-object.builder';
import {
  fieldsOfChartObject,
  normalizeChartStyle,
  restyleTypeOptions,
  styleFamilyOf,
  type ChartStyle,
  type ChartStyleType,
  type RestyleOutcome,
} from '../chart/chart-style';
import type { StyleTheme } from '../chart/style-theme';
import { ChartStyleService } from '../chart/chart-style.service';
import { StyleThemeService } from '../chart/style-theme.service';
import { themeToChartStyle } from '../chart/style-theme';

type RecordRow = Pick<
  ChatRecord,
  'id' | 'chart' | 'chartType' | 'sqlExecResult'
>;

@Injectable()
export class ChatRecordStyleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly chartStyle: ChartStyleService,
    private readonly themes: StyleThemeService,
  ) {}

  /** `instruction` → one LLM restyle round; `style` / `type` / `title` →
   *  apply a known style (a manual edit or a saved preset; a sent `title`
   *  replaces the current one — an empty one clears it — an absent one keeps
   *  it); `theme_id` → apply a saved theme resolved for the record's chart
   *  type (exclusive with `style`). Exactly one of restyle / apply. Returns
   *  the updated chart. */
  async submit(
    rid: number,
    dto: ChartRecordStyleDto,
  ): Promise<{ chart: Record<string, unknown> }> {
    if (dto.theme_id !== undefined && dto.style !== undefined) {
      throw new BadRequestException(tr('style-theme.theme_and_style'));
    }
    const record = await this.ownedRecord(rid);
    const current = this.currentChart(record);
    const wantsRestyle = dto.instruction !== undefined;
    const wantsApply =
      dto.style !== undefined ||
      dto.type !== undefined ||
      dto.title !== undefined ||
      dto.theme_id !== undefined;
    if (wantsRestyle === wantsApply) {
      throw new BadRequestException(tr('chart-style.nothing_to_do'));
    }
    let outcome: RestyleOutcome;
    if (wantsRestyle) {
      outcome = await this.chartStyle.restyle(
        {
          type: current.type,
          title: current.title,
          style: current.style,
          fields: fieldsOfChartObject(current.chart),
          rows: this.rowsOf(record),
          instruction: dto.instruction ?? '',
        },
        dto.model_id,
      );
    } else {
      const type = this.switchType(current.type, dto.type);
      let style: ChartStyle;
      if (dto.theme_id !== undefined) {
        const user = RequestContext.getUser();
        const theme = await this.themes.usableTheme(
          dto.theme_id,
          user?.oid ?? 0,
        );
        style = themeToChartStyle(theme.theme as unknown as StyleTheme, type);
      } else {
        style =
          dto.style === undefined
            ? normalizeChartStyle(current.style, type)
            : this.chartStyle.validateStyle(dto.style, type);
      }
      // a SENT title replaces the current one — an empty one clears it
      outcome = {
        type,
        title: dto.title === undefined ? current.title : dto.title.trim(),
        style,
      };
    }
    const result = this.chartStyle.applyOutcome(current.chart, outcome);
    await this.prisma.chatRecord.update({
      where: { id: rid },
      data: {
        chart: result.chart as Prisma.InputJsonValue,
        chartType: result.type,
      },
    });
    return { chart: result.chart };
  }

  // --- helpers -----------------------------------------------------------

  private async ownedRecord(rid: number): Promise<RecordRow> {
    const user = RequestContext.getUser();
    if (!user) {
      throw new ForbiddenException(tr('chat.no_context_user'));
    }
    const record = await this.prisma.chatRecord.findFirst({
      where: {
        id: rid,
        oid: user.oid,
        OR: [{ createBy: user.id }, { createBy: null }],
      },
      select: {
        id: true,
        chart: true,
        chartType: true,
        sqlExecResult: true,
      },
    });
    if (!record) {
      throw new NotFoundException(tr('chat.record_not_found', { id: rid }));
    }
    return record;
  }

  /** The stored chart object + its current type / title / style. */
  private currentChart(record: RecordRow): RestyleOutcome & {
    chart: Record<string, unknown>;
  } {
    const parsed = record.chart;
    const isObject =
      parsed != null && typeof parsed === 'object' && !Array.isArray(parsed);
    const raw = (isObject ? parsed : {}) as Record<string, unknown>;
    const chart =
      typeof raw.type === 'string'
        ? { ...raw }
        : buildQueryPrismChartObject(
            record.chartType ?? 'table',
            raw,
            this.columnsOf(record),
          );
    const type = styleFamilyOf(chart.type)
      ? (String(chart.type).trim().toLowerCase() as ChartStyleType)
      : 'table';
    return {
      chart,
      type,
      title: typeof chart.title === 'string' ? chart.title : '',
      style: normalizeChartStyle(chart.style, type),
    };
  }

  /** A type switch is only legal inside the same family. */
  private switchType(
    from: ChartStyleType,
    to: string | undefined,
  ): ChartStyleType {
    if (to === undefined) return from;
    const next = to as ChartStyleType;
    if (!restyleTypeOptions(from).includes(next)) {
      throw new BadRequestException(tr('chart-style.type_switch_invalid'));
    }
    return next;
  }

  private columnsOf(record: RecordRow): string[] {
    const columns = (record.sqlExecResult as { columns?: unknown } | null)
      ?.columns;
    return Array.isArray(columns)
      ? columns.filter((c): c is string => typeof c === 'string')
      : [];
  }

  /** The plotted rows of the record as field-keyed objects (the persisted
   *  sqlExecResult stores column-aligned arrays), capped at 50. */
  private rowsOf(record: RecordRow): Array<Record<string, unknown>> {
    const qr = record.sqlExecResult as {
      columns?: unknown;
      rows?: unknown;
    } | null;
    if (!Array.isArray(qr?.columns) || !Array.isArray(qr?.rows)) return [];
    const columns = qr.columns.map(String);
    return qr.rows
      .slice(0, 50)
      .map((row) =>
        Object.fromEntries(
          columns.map((col, i) => [col, Array.isArray(row) ? row[i] : null]),
        ),
      );
  }
}
