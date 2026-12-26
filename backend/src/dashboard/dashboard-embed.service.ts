// DashboardEmbedService — the iframe embed links of ONE dashboard: their
// lifecycle (workspace admins) and the public link surface the embed page
// uses (info → session → content).
//
// Management is workspace-scoped: a link belongs to the caller's oid and to a
// LEAF dashboard of that workspace. Its queries later run as `runAsUid` — the
// admin who created it — so an embed never widens anyone's data access.
// The security model (token / password / expiry / origin handshake / sessions)
// is spelled out in dashboard-embed-policy.ts.
//
// Content is the dashboard in the load_resource wire shape with its chart data
// refreshed, and nothing else: an embed session opens content, query (the
// page's filter refresh) and filter_options — the last two re-run stored SQL
// with caller-chosen values, so they share content's per-link rate limit.
//
// Known limitations: the run-as identity is fixed at creation (the link
// reflects THAT user's data permissions, not the dashboard owner's); the
// password throttle and the content rate limit are in-process; the embed
// exposes stored SQL results only — no chat, no LLM.
import * as bcrypt from 'bcryptjs';
import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  HttpException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import type { DashboardEmbed, Prisma } from '@prisma/client';
import { RequestContext } from '../common/context/request-context';
import { tr } from '../common/i18n/translate';
import { PrismaService } from '../database/prisma.service';
import type {
  CreateDashboardEmbedDto,
  EmbedQueryDto,
  UpdateDashboardEmbedDto,
} from '../common/dtos/dashboard-embed.dto';
// a VALUE import on purpose: @Injectable() emits the constructor parameter
// types as injection tokens, and `import type` emits undefined for them
import { DashboardService, type ViewQueryResult } from './dashboard.service';
import type { DashboardEnumOption, ParamValues } from './dashboard-params';
import {
  ContentRateLimiter,
  EMBED_ORIGINS_MAX,
  EMBED_PURPOSE,
  PasswordAttemptLimiter,
  embedSigningSecret,
  embedState,
  newEmbedToken,
  normalizeOrigin,
  parseOrigins,
  sessionExpiry,
  stripEmbedFilters,
  stripEmbedViewInfo,
  tokensMatch,
} from './dashboard-embed-policy';
import { assertUsableLink } from './dashboard-embed-state';

/** What the embed page learns about a link before it authenticates. */
export interface EmbedInfo {
  state: 'active';
  name: string;
  has_password: boolean;
}

/** The dashboard of a link, in the shape the dashboard preview renders — and
 *  ONLY that: no owner ids, no stored SQL (see stripEmbedViewInfo). */
export interface EmbedContent {
  id: number;
  name: string;
  canvas_style_data: string;
  component_data: string;
  canvas_view_info: string;
  /** JSON string of the filter definitions without their option SQL. */
  filters: string;
  /** The filter values the server resolved for this read (the defaults). */
  resolved_params: ParamValues;
  expires_at: number | null;
  /** Parent-page origins allowed to embed the link; empty = any origin. */
  allowed_origins: string[];
}

/** The embed page's filter refresh (query): refreshed views + resolved values. */
export interface EmbedQueryResult {
  views: Record<string, ViewQueryResult>;
  params: ParamValues;
}

@Injectable()
export class DashboardEmbedService {
  private readonly limiter = new PasswordAttemptLimiter();
  private readonly contentLimiter = new ContentRateLimiter();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly dashboardService: DashboardService,
  ) {}

  // --- management (workspace admins) --------------------------------------

  async list(dashboardId: number): Promise<DashboardEmbed[]> {
    const { oid } = this.actor();
    await this.leafDashboard(dashboardId, oid);
    return this.prisma.dashboardEmbed.findMany({
      where: { oid, dashboardId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async create(dto: CreateDashboardEmbedDto): Promise<DashboardEmbed> {
    const actor = this.actor();
    await this.leafDashboard(dto.dashboard_id, actor.oid);
    // the same trimmed minimum as update(): a whitespace-only or too-short
    // password is refused instead of silently publishing an open link
    const password = dto.password?.trim() ?? '';
    if (dto.password !== undefined && password.length < 4) {
      throw new BadRequestException(tr('dashboard.embed_password_short'));
    }
    return this.prisma.dashboardEmbed.create({
      data: {
        oid: actor.oid,
        dashboardId: dto.dashboard_id,
        name: dto.name.trim(),
        token: newEmbedToken(),
        passwordHash: password ? await bcrypt.hash(password, 10) : null,
        domain: this.validatedDomain(dto.domain),
        expiresAt: this.expiresAt(dto.expires_at),
        runAsUid: actor.id,
        createBy: actor.id,
      },
    });
  }

  async update(
    id: number,
    dto: UpdateDashboardEmbedDto,
  ): Promise<DashboardEmbed> {
    const { oid } = this.actor();
    const row = await this.owned(id, oid);
    const data: Prisma.DashboardEmbedUpdateInput = {};
    // credential / reach changes kill the sessions issued before them
    let bump = false;
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.domain !== undefined) {
      data.domain = this.validatedDomain(dto.domain);
      bump = true;
    }
    if (dto.expires_at !== undefined) {
      data.expiresAt = this.expiresAt(dto.expires_at);
      bump = true;
    }
    if (dto.clear_password) {
      data.passwordHash = null;
      bump = true;
    } else if (dto.password !== undefined) {
      const password = dto.password.trim();
      if (password.length < 4) {
        throw new BadRequestException(tr('dashboard.embed_password_short'));
      }
      data.passwordHash = await bcrypt.hash(password, 10);
      bump = true;
    }
    if (dto.status !== undefined) {
      data.status = dto.status;
      if (dto.status === 'disabled') bump = true;
    }
    if (bump) data.sessionVersion = { increment: 1 };
    return this.prisma.dashboardEmbed.update({ where: { id: row.id }, data });
  }

  async remove(id: number): Promise<{ success: true }> {
    await this.owned(id, this.actor().oid);
    await this.prisma.dashboardEmbed.delete({ where: { id } });
    return { success: true };
  }

  // --- public link surface -------------------------------------------------

  async info(token: string): Promise<EmbedInfo> {
    const link = await this.byToken(token);
    assertUsableLink(link);
    return {
      state: 'active',
      name: link.name,
      has_password: link.passwordHash != null,
    };
  }

  /** Exchange the link's password for a session token (header
   *  `X-QUERYPRISM-EMBED-TOKEN`). A link without a password issues one to
   *  anyone holding the URL. */
  async createSession(
    token: string,
    password: string | undefined,
  ): Promise<{ access_token: string; expires_at: number }> {
    const link = await this.byToken(token);
    assertUsableLink(link);
    if (link.passwordHash) {
      const key = String(link.id);
      if (this.limiter.isLocked(key)) {
        throw new HttpException(tr('dashboard.embed_too_many_attempts'), 429);
      }
      const ok = password
        ? await bcrypt.compare(password, link.passwordHash)
        : false;
      if (!ok) {
        this.limiter.recordFailure(key);
        throw new UnauthorizedException(
          tr(
            password
              ? 'dashboard.embed_password_wrong'
              : 'dashboard.embed_password_required',
          ),
        );
      }
      this.limiter.reset(key);
    }
    const expiresAt = sessionExpiry(link.expiresAt);
    const access_token = await this.jwtService.signAsync(
      { purpose: EMBED_PURPOSE, embed_id: link.id, ver: link.sessionVersion },
      {
        secret: embedSigningSecret(this.jwtSecret()),
        expiresIn: Math.max(
          1,
          Math.floor((expiresAt.getTime() - Date.now()) / 1000),
        ),
      },
    );
    return { access_token, expires_at: expiresAt.getTime() };
  }

  /** The dashboard of an authenticated link. `pathToken` is the token in the
   *  URL: a session of link A must not read the content of link B. Every
   *  read re-runs the dashboard's stored SQL, so reads are rate-limited per
   *  link (ContentRateLimiter) — the only SQL an anonymous URL can trigger. */
  async content(
    link: DashboardEmbed,
    pathToken: string,
  ): Promise<EmbedContent> {
    this.assertReadable(link, pathToken);
    const row = await this.dashboardService.loadEmbedded(
      link.dashboardId,
      link.oid,
    );
    return {
      id: row.id,
      name: row.name,
      canvas_style_data: JSON.stringify(row.canvasStyleData ?? {}),
      component_data: JSON.stringify(row.componentData ?? []),
      canvas_view_info: JSON.stringify(
        stripEmbedViewInfo(
          row.canvasViewInfo,
          tr('dashboard.embed_component_failed'),
        ),
      ),
      filters: JSON.stringify(stripEmbedFilters(row.filters)),
      resolved_params: row.resolvedParams,
      expires_at: link.expiresAt ? link.expiresAt.getTime() : null,
      allowed_origins: parseOrigins(link.domain),
    };
  }

  /** The page's filter refresh: the link's dashboard re-queried with the
   *  values (the stored SQL never leaves the server). A failed view reports
   *  the generic message, like content. */
  async query(
    link: DashboardEmbed,
    pathToken: string,
    body: EmbedQueryDto,
  ): Promise<EmbedQueryResult> {
    this.assertReadable(link, pathToken);
    const failedMessage = tr('dashboard.embed_component_failed');
    const out = await this.dashboardService.queryEmbedded(
      link.dashboardId,
      link.oid,
      body.params ?? {},
      body.component_ids,
    );
    const views: Record<string, ViewQueryResult> = {};
    for (const [id, view] of Object.entries(out.views)) {
      views[id] = {
        ...view,
        message: view.status === 'failed' ? failedMessage : '',
      };
    }
    return { views, params: out.params };
  }

  /** The options of one enum filter (static list, or its stored option SQL
   *  executed server-side — the SQL itself is never returned). */
  async filterOptions(
    link: DashboardEmbed,
    pathToken: string,
    name: string,
  ): Promise<DashboardEnumOption[]> {
    this.assertReadable(link, pathToken);
    return this.dashboardService.filterOptionsEmbedded(
      link.dashboardId,
      link.oid,
      name,
    );
  }

  // --- helpers -------------------------------------------------------------

  /** The gate every SQL-running public read passes: the session's link is the
   *  one in the path, the link is live, and the link has rate budget left. */
  private assertReadable(link: DashboardEmbed, pathToken: string): void {
    if (!tokensMatch(link.token, pathToken)) {
      throw new NotFoundException(tr('dashboard.embed_not_found'));
    }
    const state = embedState(link);
    if (state !== 'active') {
      throw state === 'expired'
        ? new GoneException(tr('dashboard.embed_expired'))
        : new NotFoundException(tr('dashboard.embed_not_found'));
    }
    if (!this.contentLimiter.allow(String(link.id))) {
      throw new HttpException(tr('dashboard.embed_too_many_requests'), 429);
    }
  }

  private async byToken(token: string): Promise<DashboardEmbed | null> {
    return this.prisma.dashboardEmbed.findUnique({ where: { token } });
  }

  private async leafDashboard(id: number, oid: number): Promise<void> {
    const row = await this.prisma.coreDashboard.findFirst({
      where: { id, oid, nodeType: 'leaf' },
      select: { id: true },
    });
    if (!row) {
      throw new NotFoundException(tr('dashboard.dashboard_not_found', { id }));
    }
  }

  private async owned(id: number, oid: number): Promise<DashboardEmbed> {
    const row = await this.prisma.dashboardEmbed.findFirst({
      where: { id, oid },
    });
    if (!row) {
      throw new NotFoundException(tr('dashboard.embed_not_found'));
    }
    return row;
  }

  /** null = never; otherwise a moment in the future. */
  private expiresAt(raw: string | null | undefined): Date | null {
    if (raw == null) return null;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
      throw new BadRequestException(tr('dashboard.embed_expires_past'));
    }
    return date;
  }

  /** The stored whitelist: normalized origins joined by ", " (null = any). */
  private validatedDomain(raw: string | null | undefined): string | null {
    const entries = (raw ?? '')
      .split(/[,;]/)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    if (entries.length === 0) return null;
    if (entries.length > EMBED_ORIGINS_MAX) {
      throw new BadRequestException(tr('dashboard.embed_domain_invalid'));
    }
    const origins = entries.map((entry) => {
      const origin = normalizeOrigin(entry);
      if (origin === null) {
        throw new BadRequestException(tr('dashboard.embed_domain_invalid'));
      }
      return origin;
    });
    return Array.from(new Set(origins)).join(', ');
  }

  private jwtSecret(): string {
    return this.config.get<string>('jwt.secret') ?? '';
  }

  private actor(): { id: number; oid: number } {
    const user = RequestContext.getUser();
    if (!user || user.oid === undefined) {
      throw new ForbiddenException(tr('common.user_unresolved'));
    }
    return { id: user.id, oid: user.oid };
  }
}
