// StyleThemeService — ONE quota-charged LLM round that turns "a calm
// blue-green annual-report look, lots of whitespace" into a design-token
// theme (chart/style-theme.ts), grounded by the design references the
// administrator enabled from Agent Skills (SkillRegistry), plus the
// workspace-scoped saved themes (StyleTheme).
//
// generate() is stateless: the caller (StylePanel) previews the resolved
// styles and saves the theme when it is happy. A refinement round passes the
// current draft as `baseTheme`: the model's answer is merged onto it (null
// drops a token, an omitted token is kept), so "make the background warmer"
// never loses the rest of the theme.
//
// Known limitations: one round, no retry — an unusable answer is a 400;
// the contrast check is advisory (hex colors only); the guides are whatever
// the administrator enabled, so two workspaces of one deployment share them.
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type StyleTheme as StyleThemeRow } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { RequestContext } from '../common/context/request-context';
import { ADMIN_UID } from '../auth/admin.guard';
import { tr } from '../common/i18n/translate';
import { GeneratorService } from '../llm/generator.service';
import type { AiModelQuestion } from '../llm/ai-question';
import { fenceUntrusted } from '../llm/prompt-fence';
import { QuotaExceededError, QuotaService } from '../quota/quota.service';
import { chargeLlmGenerator } from '../quota/charge-generator';
import { SkillRegistry } from '../skill/skill-registry';
import {
  extractStyleThemeAnswer,
  mergeStyleTheme,
  normalizeStyleTheme,
  renderThemeSchemaPrompt,
  resolveStyleTheme,
  themeContrastWarnings,
  type StyleTheme,
  type StyleThemeAnswer,
  type ThemeWarning,
} from './style-theme';
import type { ChartStyle, ChartStyleType } from './chart-style';

export interface GenerateStyleThemeRequest {
  instruction: string;
  /** The theme to refine; undefined = a fresh theme. */
  baseTheme?: unknown;
}

/** What one theme round (or a resolve) decided. `resolved_styles` is the
 *  ChartStyle per chart type, so the client applies a theme without
 *  mirroring the mapping. */
export interface ThemeOutcome {
  name: string;
  theme: StyleTheme;
  /** Advisory contrast codes (see themeContrastWarnings). */
  warnings: ThemeWarning[];
  resolved_styles: Record<ChartStyleType, ChartStyle>;
  /** The skills whose design guides were in the prompt. */
  skills: string[];
}

const NO_GUIDES =
  '(no design guide is loaded — design from first principles: one color ' +
  'system, lightness as data, contrast gates)';

@Injectable()
export class StyleThemeService {
  private readonly logger = new Logger(StyleThemeService.name);

  constructor(
    private readonly generator: GeneratorService,
    private readonly quota: QuotaService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly skills: SkillRegistry,
  ) {}

  // --- generate / resolve --------------------------------------------------

  /** One quota-charged LLM round. 400 for an unusable base theme or answer,
   *  429 when the daily budget is spent. */
  async generate(
    req: GenerateStyleThemeRequest,
    modelId?: number,
  ): Promise<ThemeOutcome> {
    let base: StyleTheme | undefined;
    if (req.baseTheme !== undefined) {
      const normalized = normalizeStyleTheme(req.baseTheme);
      if (!normalized) {
        throw new BadRequestException(tr('style-theme.base_invalid'));
      }
      base = normalized.theme;
    }
    const guides = await this.skills.styleGuides();
    const ctx: AiModelQuestion = {
      lang: RequestContext.getUser()?.language ?? 'en',
      queryprismName:
        this.config.get<string>('chat.queryprismName') ?? 'QueryPrism',
      // Unused by the style_theme templates — a placeholder satisfies the type.
      engine: 'MySQL',
      question: '',
      styleGuides: guides.text
        ? fenceUntrusted(guides.text, 'style_guides')
        : NO_GUIDES,
      themeSchema: renderThemeSchemaPrompt(),
      currentTheme: base ? JSON.stringify(base) : '',
      styleRequest: req.instruction.trim(),
    };
    let answer: StyleThemeAnswer | null = null;
    try {
      const gen = chargeLlmGenerator(
        {
          quota: this.quota,
          oid: () => RequestContext.getUser()?.oid ?? 0,
          warn: (m) => this.logger.warn(m),
        },
        this.generator.generateStyleTheme(ctx, modelId),
      );
      for await (const ev of gen) {
        if (ev.type === 'result') {
          const result = ev.data as { text: string } | null;
          answer = result ? extractStyleThemeAnswer(result.text) : null;
        }
      }
    } catch (e) {
      if (e instanceof QuotaExceededError) {
        throw new HttpException(tr('style-theme.quota_exceeded'), 429);
      }
      throw e;
    }
    if (!answer) {
      throw new BadRequestException(tr('style-theme.unusable'));
    }
    // A refinement merges the (possibly partial) answer onto the draft so
    // untouched tokens survive; a full answer simply overrides everything.
    const merged = base ? mergeStyleTheme(base, answer.raw) : null;
    const theme =
      merged?.theme ?? normalizeStyleTheme(answer.raw)?.theme ?? null;
    if (!theme) {
      throw new BadRequestException(tr('style-theme.unusable'));
    }
    return this.outcome(answer.name, theme, guides.skills);
  }

  /** Normalize a (hand-edited) theme and resolve it — no LLM round. */
  resolve(input: unknown): ThemeOutcome {
    const normalized = normalizeStyleTheme(input);
    if (!normalized) {
      throw new BadRequestException(tr('style-theme.theme_invalid'));
    }
    return {
      name: '',
      theme: normalized.theme,
      warnings: normalized.warnings,
      resolved_styles: resolveStyleTheme(normalized.theme),
      skills: [],
    };
  }

  // --- saved themes --------------------------------------------------------

  async list(): Promise<StyleThemeRow[]> {
    const { oid } = this.actor();
    return this.prisma.styleTheme.findMany({
      where: { oid },
      orderBy: [{ updatedAt: 'desc' }],
    });
  }

  async create(dto: {
    name: string;
    theme: Record<string, unknown>;
    prompt?: string;
    skills?: string[];
  }): Promise<StyleThemeRow> {
    const { oid, id } = this.actor();
    const theme = this.validTheme(dto.theme);
    return this.prisma.styleTheme.create({
      data: {
        oid,
        name: dto.name.trim(),
        theme: theme as unknown as Prisma.InputJsonValue,
        prompt: dto.prompt?.trim().slice(0, 500) || null,
        skills:
          dto.skills && dto.skills.length > 0
            ? dto.skills.slice(0, 16)
            : undefined,
        createBy: id,
      },
    });
  }

  async update(
    id: number,
    dto: { name?: string; theme?: Record<string, unknown> },
  ): Promise<StyleThemeRow> {
    const row = await this.writableTheme(id, this.actor());
    return this.prisma.styleTheme.update({
      where: { id },
      data: {
        name: dto.name ? dto.name.trim() : row.name,
        theme: (dto.theme === undefined
          ? this.validTheme(row.theme)
          : this.validTheme(dto.theme)) as unknown as Prisma.InputJsonValue,
      },
    });
  }

  async remove(id: number): Promise<{ success: true }> {
    await this.writableTheme(id, this.actor());
    await this.prisma.styleTheme.delete({ where: { id } });
    return { success: true };
  }

  /** A theme of the caller's workspace, for applying it to a record.
   *  Applying is reading: every member may use every theme of the workspace.
   *  The stored tokens are normalized again on read (a hand-edited row must
   *  not leak an out-of-range value); an unusable row counts as missing. */
  async usableTheme(id: number, oid: number): Promise<StyleThemeRow> {
    const row = await this.prisma.styleTheme.findFirst({
      where: { id, oid },
    });
    const normalized = row ? normalizeStyleTheme(row.theme) : null;
    if (!row || !normalized) {
      throw new NotFoundException(tr('style-theme.not_found'));
    }
    return {
      ...row,
      theme: normalized.theme as unknown as Prisma.JsonValue,
    };
  }

  // --- helpers -------------------------------------------------------------

  private outcome(
    name: string,
    theme: StyleTheme,
    skills: string[],
  ): ThemeOutcome {
    return {
      name,
      theme,
      warnings: themeContrastWarnings(theme),
      resolved_styles: resolveStyleTheme(theme),
      skills,
    };
  }

  private validTheme(input: unknown): StyleTheme {
    const normalized = normalizeStyleTheme(input);
    if (!normalized) {
      throw new BadRequestException(tr('style-theme.theme_invalid'));
    }
    return normalized.theme;
  }

  private actor(): { id: number; oid: number; weight: number } {
    const user = RequestContext.getUser();
    if (!user || user.oid === undefined) {
      throw new ForbiddenException(tr('common.user_unresolved'));
    }
    return { id: user.id, oid: user.oid, weight: user.weight ?? 0 };
  }

  /** The theme in the caller's workspace, refusing a write by anyone but its
   *  creator, a workspace admin or uid 1. */
  private async writableTheme(
    id: number,
    user: { id: number; oid: number; weight: number },
  ): Promise<StyleThemeRow> {
    const row = await this.prisma.styleTheme.findFirst({
      where: { id, oid: user.oid },
    });
    if (!row) {
      throw new NotFoundException(tr('style-theme.not_found'));
    }
    if (
      row.createBy !== user.id &&
      user.id !== ADMIN_UID &&
      user.weight === 0
    ) {
      throw new ForbiddenException(tr('style-theme.read_only'));
    }
    return row;
  }
}
