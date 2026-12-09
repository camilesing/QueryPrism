// assertUsableLink — the ONE place that turns a link's state into an HTTP
// error, shared by DashboardEmbedService (public routes) and EmbedTokenGuard:
// 410 Gone for an expired link (the viewer can be told), 404 for an unknown or
// disabled one (no hint that it ever existed).
import { GoneException, NotFoundException } from '@nestjs/common';
import { tr } from '../common/i18n/translate';
import { embedState } from './dashboard-embed-policy';

export function assertUsableLink<
  T extends { status: string; expiresAt: Date | null },
>(link: T | null, now: Date = new Date()): asserts link is T {
  const state = embedState(link, now);
  if (state === 'expired') {
    throw new GoneException(tr('dashboard.embed_expired'));
  }
  if (state !== 'active') {
    throw new NotFoundException(tr('dashboard.embed_not_found'));
  }
}
