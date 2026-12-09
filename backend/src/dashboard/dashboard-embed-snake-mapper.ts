// dashboard-embed-snake-mapper — pure functions mapping a DashboardEmbed row
// to the wire shape of the management page. The bcrypt hash never leaves the
// service: the page only learns `has_password`. `domain` is emitted as the
// parsed origin list, `state` as the link's state at read time.
import type { DashboardEmbed } from '@prisma/client';
import {
  embedState,
  parseOrigins,
  type EmbedLinkState,
} from './dashboard-embed-policy';

export interface DashboardEmbedSnake {
  id: number;
  dashboard_id: number;
  name: string;
  token: string;
  has_password: boolean;
  domain: string[];
  expires_at: number | null;
  status: string;
  state: EmbedLinkState;
  create_by: number;
  create_time: number;
  update_time: number;
}

export function toEmbedSnake(row: DashboardEmbed): DashboardEmbedSnake {
  return {
    id: row.id,
    dashboard_id: row.dashboardId,
    name: row.name,
    token: row.token,
    has_password: row.passwordHash != null,
    domain: parseOrigins(row.domain),
    expires_at: row.expiresAt ? row.expiresAt.getTime() : null,
    status: row.status,
    state: embedState(row),
    create_by: row.createBy,
    create_time: row.createdAt.getTime(),
    update_time: row.updatedAt.getTime(),
  };
}
