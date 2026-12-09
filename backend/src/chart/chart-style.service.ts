// ChartStyleService — ONE LLM round that turns "make it blue with rounded
// bars" into a whitelisted ChartStyle patch for an existing chart, plus the
// workspace-scoped saved style presets (ChartStylePreset).
//
// restyle() is stateless: the caller owns the chart (ChatRecordStyleService
// loads + persists a chat record; the dashboard editor keeps the style inside
// its own view JSON). The call is quota-charged like every generator call.
//
// Presets are readable by every workspace member and writable by their
// creator, a workspace admin or uid 1.
//
// Known limitations: one round, no retry — an unusable answer is a 400 and
// the caller may ask again; the model only sees up to 10 sample rows; the
// prompt carries no workspace style conventions.
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type ChartStylePreset } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { RequestContext } from '../common/context/request-context';
import { ADMIN_UID } from '../auth/admin.guard';
import { tr } from '../common/i18n/translate';
import { GeneratorService, parseRestyleResult } from '../llm/generator.service';
import type { AiModelQuestion } from '../llm/ai-question';
import { fenceUntrusted } from '../llm/prompt-fence';
import { QuotaExceededError, QuotaService } from '../quota/quota.service';
import { chargeLlmGenerator } from '../quota/charge-generator';
import {
  boundFields,
  isChartStyleEmpty,
  mergeChartStyle,
  normalizeChartStyle,
  renderChartBrief,
  renderChartSampleRows,
  renderChartStylePrompt,
  restyleTypeOptions,
  styleFamilyOf,
  type ChartFields,
  type ChartStyle,
  type ChartStyleType,
  type RestyleOutcome,
} from './chart-style';

/** What a restyle needs to know about the chart it restyles. */
export interface RestyleRequest {
  type: string;
  title?: string;
  style?: unknown;
  fields?: ChartFields;
  rows?: ReadonlyArray<Record<string, unknown>>;
  instruction: string;
}

/** A persisted chart object plus the outcome that produced it. */
export interface ChartWithStyle {
  type: ChartStyleType;
  title: string;
  style: ChartStyle;
  /** The full chart object (`{type, title, axis | columns, style?}`). */
  chart: Record<string, unknown>;
}

@Injectable()
export class ChartStyleService {
  private readonly logger = new Logger(ChartStyleService.name);

  constructor(
    private readonly generator: GeneratorService,
    private readonly quota: QuotaService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  // --- restyle -----------------------------------------------------------

  /** One quota-charged LLM round. Throws 400 for a type that cannot be
   *  restyled or an unusable answer, 429 when the daily budget is spent. */
  async restyle(
    req: RestyleRequest,
    modelId?: number,
  ): Promise<RestyleOutcome> {
    const family = styleFamilyOf(req.type);
    if (!family) {
      throw new BadRequestException(tr('chart-style.unsupported_type'));
    }
    const type = req.type.trim().toLowerCase() as ChartStyleType;
    const current: RestyleOutcome = {
      type,
      title: (req.title ?? '').trim().slice(0, 200),
      style: normalizeChartStyle(req.style, type),
    };
    const ctx = this.context(current, req);
    let outcome: RestyleOutcome | null = null;
    try {
      const gen = chargeLlmGenerator(
        {
          quota: this.quota,
          oid: () => RequestContext.getUser()?.oid ?? 0,
          warn: (m) => this.logger.warn(m),
        },
        this.generator.restyleChart(ctx, modelId),
      );
      for await (const ev of gen) {
        if (ev.type === 'result') {
          const result = ev.data as { text: string } | null;
          outcome = result ? parseRestyleResult(result.text, current) : null;
        }
      }
    } catch (e) {
      if (e instanceof QuotaExceededError) {
        throw new HttpException(tr('chart-style.quota_exceeded'), 429);
      }
      throw e;
    }
    if (!outcome) {
      throw new BadRequestException(tr('chart-style.restyle_failed'));
    }
    return outcome;
  }

  /** Fold an outcome back into a chart object: the style is stored as the
   *  object's `style` member (dropped when empty) and a type / title change
   *  is written onto the object itself. Field bindings are kept as they are. */
  applyOutcome(
    chart: Record<string, unknown>,
    outcome: RestyleOutcome,
  ): ChartWithStyle {
    const next: Record<string, unknown> = { ...chart };
    if (isChartStyleEmpty(outcome.style)) delete next.style;
    else next.style = outcome.style;
    next.type = outcome.type;
    next.title = outcome.title;
    return { ...outcome, chart: next };
  }

  /** Validate a whole style (a manual edit or a saved preset) for `type`. */
  validateStyle(style: unknown, type: string): ChartStyle {
    const family = styleFamilyOf(type);
    if (!family) {
      throw new BadRequestException(tr('chart-style.unsupported_type'));
    }
    return normalizeChartStyle(
      style,
      type.trim().toLowerCase() as ChartStyleType,
    );
  }

  /** Merge a style patch (partial edits) onto a base style. */
  mergeStyle(
    base: ChartStyle | undefined,
    patch: unknown,
    type: string,
  ): ChartStyle {
    const family = styleFamilyOf(type);
    if (!family) {
      throw new BadRequestException(tr('chart-style.unsupported_type'));
    }
    return mergeChartStyle(
      base,
      patch,
      type.trim().toLowerCase() as ChartStyleType,
    );
  }

  /** The types `from` may switch to. */
  typeOptions(from: string): ChartStyleType[] {
    return styleFamilyOf(from)
      ? restyleTypeOptions(from as ChartStyleType)
      : [];
  }

  // --- presets -----------------------------------------------------------

  async listPresets(chartType?: string): Promise<ChartStylePreset[]> {
    const { oid } = this.actor();
    const where: Prisma.ChartStylePresetWhereInput = { oid };
    if (chartType) where.chartType = this.validType(chartType);
    return this.prisma.chartStylePreset.findMany({
      where,
      orderBy: [{ chartType: 'asc' }, { updatedAt: 'desc' }],
    });
  }

  async createPreset(dto: {
    name: string;
    chart_type: string;
    style: Record<string, unknown>;
  }): Promise<ChartStylePreset> {
    const { oid, id } = this.actor();
    const type = this.validType(dto.chart_type);
    const style = normalizeChartStyle(dto.style, type);
    if (isChartStyleEmpty(style)) {
      throw new BadRequestException(tr('chart-style.preset_style_empty'));
    }
    return this.prisma.chartStylePreset.create({
      data: {
        oid,
        name: dto.name.trim(),
        chartType: type,
        style: style as Prisma.InputJsonValue,
        createBy: id,
      },
    });
  }

  async updatePreset(
    id: number,
    dto: {
      name?: string;
      chart_type?: string;
      style?: Record<string, unknown>;
    },
  ): Promise<ChartStylePreset> {
    const user = this.actor();
    const row = await this.writablePreset(id, user);
    const type = this.validType(dto.chart_type ?? row.chartType);
    const style =
      dto.style === undefined
        ? normalizeChartStyle(row.style, type)
        : normalizeChartStyle(dto.style, type);
    if (isChartStyleEmpty(style)) {
      throw new BadRequestException(tr('chart-style.preset_style_empty'));
    }
    return this.prisma.chartStylePreset.update({
      where: { id },
      data: {
        name: dto.name ? dto.name.trim() : row.name,
        chartType: type,
        style: style as Prisma.InputJsonValue,
      },
    });
  }

  async removePreset(id: number): Promise<{ success: true }> {
    await this.writablePreset(id, this.actor());
    await this.prisma.chartStylePreset.delete({ where: { id } });
    return { success: true };
  }

  // --- helpers -----------------------------------------------------------

  private context(
    current: RestyleOutcome,
    req: RestyleRequest,
  ): AiModelQuestion {
    const fields = req.fields ?? {};
    return {
      lang: RequestContext.getUser()?.language ?? 'en',
      queryprismName:
        this.config.get<string>('chat.queryprismName') ?? 'QueryPrism',
      // Unused by the restyle templates — a placeholder satisfies the type.
      engine: 'MySQL',
      question: '',
      chartContext: fenceUntrusted(
        renderChartBrief({ type: current.type, title: current.title, fields }),
        'chart',
      ),
      chartSampleRows: fenceUntrusted(
        renderChartSampleRows(
          req.rows ?? [],
          boundFields(current.type, fields),
        ),
        'chart_sample_rows',
      ),
      styleSchema: renderChartStylePrompt(current.type, current.style),
      currentStyle: JSON.stringify(current.style),
      typeOptions: restyleTypeOptions(current.type).join(', '),
      styleRequest: req.instruction.trim(),
    };
  }

  private validType(type: string): ChartStyleType {
    const t = typeof type === 'string' ? type.trim().toLowerCase() : '';
    if (!styleFamilyOf(t)) {
      throw new BadRequestException(tr('chart-style.unsupported_type'));
    }
    return t as ChartStyleType;
  }

  private actor(): { id: number; oid: number; weight: number } {
    const user = RequestContext.getUser();
    if (!user || user.oid === undefined) {
      throw new ForbiddenException(tr('common.user_unresolved'));
    }
    return { id: user.id, oid: user.oid, weight: user.weight ?? 0 };
  }

  /** The preset in the caller's workspace, refusing a write by anyone but
   *  its creator, a workspace admin or uid 1. */
  private async writablePreset(
    id: number,
    user: { id: number; oid: number; weight: number },
  ): Promise<ChartStylePreset> {
    const row = await this.prisma.chartStylePreset.findFirst({
      where: { id, oid: user.oid },
    });
    if (!row) {
      throw new NotFoundException(tr('chart-style.preset_not_found'));
    }
    if (
      row.createBy !== user.id &&
      user.id !== ADMIN_UID &&
      user.weight === 0
    ) {
      throw new ForbiddenException(tr('chart-style.preset_read_only'));
    }
    return row;
  }
}
