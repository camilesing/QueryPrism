// EmbedTokenGuard — authenticates the ONE route an embed session may call
// (`GET /embed/dashboard/:token/content`) with the session token of a
// dashboard embed link (header `X-QUERYPRISM-EMBED-TOKEN`).
//
// The token is a JWT signed with a secret DERIVED from the login JWT secret
// (dashboard-embed-policy.embedSigningSecret), so it is rejected by every
// JwtAuthGuard route — and a login JWT here. Beyond the signature, every
// request re-reads the link row: disabled / expired / sessionVersion bumped
// since the session was issued → dead. The request then runs AS the link's
// run-as user, who must still be an active member of the link's workspace —
// an embed must not outlive its owner's access.
//
// Populates req.user + the ALS store (the DatasourceService.execSql scope of
// the dashboard refresh reads the oid from there) and `req.embed`.
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import type { DashboardEmbed } from '@prisma/client';
import {
  requestContextStorage,
  type CurrentUserInfo,
} from '../common/context/request-context';
import { tr } from '../common/i18n/translate';
import { PrismaService } from '../database/prisma.service';
import { ADMIN_UID } from '../auth/admin.guard';
import { EMBED_PURPOSE, embedSigningSecret } from './dashboard-embed-policy';
import { assertUsableLink } from './dashboard-embed-state';

interface EmbedJwtPayload {
  purpose?: string;
  embed_id?: number;
  ver?: number;
}

export type EmbedRequest = Request & {
  user?: CurrentUserInfo;
  embed?: DashboardEmbed;
};

@Injectable()
export class EmbedTokenGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<EmbedRequest>();
    const raw = req.header('x-queryprism-embed-token');
    const token = raw?.startsWith('Bearer ') ? raw.slice(7) : raw;
    if (!token) {
      throw new UnauthorizedException(tr('auth.not_logged_in'));
    }
    let payload: EmbedJwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<EmbedJwtPayload>(token, {
        secret: embedSigningSecret(this.jwtSecret()),
      });
    } catch {
      throw new UnauthorizedException(tr('auth.token_expired'));
    }
    if (
      payload.purpose !== EMBED_PURPOSE ||
      !Number.isInteger(payload.embed_id)
    ) {
      throw new UnauthorizedException(tr('auth.not_logged_in'));
    }
    const link = await this.prisma.dashboardEmbed.findUnique({
      where: { id: payload.embed_id },
    });
    assertUsableLink(link);
    if (payload.ver !== link.sessionVersion) {
      // the password / whitelist / expiry changed after this session was issued
      throw new UnauthorizedException(tr('auth.token_expired'));
    }
    const user = await this.prisma.user.findUnique({
      where: { id: link.runAsUid },
      select: {
        id: true,
        account: true,
        language: true,
        status: true,
        userWorkspaces: { select: { oid: true } },
      },
    });
    if (
      !user ||
      user.status !== 1 ||
      (user.id !== ADMIN_UID &&
        !user.userWorkspaces.some((m) => m.oid === link.oid))
    ) {
      throw new UnauthorizedException(tr('dashboard.embed_run_as_unavailable'));
    }
    // the session acts in the LINK's workspace, whatever the user's default is
    req.user = {
      id: user.id,
      account: user.account,
      oid: link.oid,
      language: user.language,
    };
    const store = requestContextStorage.getStore();
    if (store) store.user = req.user;
    req.embed = link;
    return true;
  }

  private jwtSecret(): string {
    return this.config.get<string>('jwt.secret') ?? '';
  }
}
