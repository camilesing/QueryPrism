// style-theme snake mappers — pure functions, applied in the controllers
// (protects the service specs).
import type { StyleTheme } from '@prisma/client';
import { RequestContext } from '../common/context/request-context';
import { ADMIN_UID } from '../auth/admin.guard';
import type { ChartStyle, ChartStyleType } from './chart-style';
import {
  normalizeStyleTheme,
  resolveStyleTheme,
  themeContrastWarnings,
  type ThemeWarning,
} from './style-theme';

/** A saved theme as the StylePanel reads it: the tokens plus the resolved
 *  chart styles (so the client never mirrors the mapping), the advisory
 *  contrast codes, and `can_write` for edit / delete. */
export interface StyleThemeSnake {
  id: number;
  name: string;
  theme: unknown;
  prompt: string | null;
  skills: string[];
  create_by: number;
  can_write: boolean;
  create_time: number;
  update_time: number;
  warnings: ThemeWarning[];
  resolved_styles: Record<ChartStyleType, ChartStyle>;
}

export function toThemeSnake(row: StyleTheme): StyleThemeSnake {
  const user = RequestContext.getUser();
  const canWrite =
    !!user &&
    (row.createBy === user.id ||
      user.id === ADMIN_UID ||
      (user.weight ?? 0) !== 0);
  const normalized = normalizeStyleTheme(row.theme);
  const skills = Array.isArray(row.skills)
    ? row.skills.filter((s): s is string => typeof s === 'string')
    : [];
  return {
    id: row.id,
    name: row.name,
    theme: normalized?.theme ?? row.theme,
    prompt: row.prompt,
    skills,
    create_by: row.createBy,
    can_write: canWrite,
    create_time: row.createdAt.getTime(),
    update_time: row.updatedAt.getTime(),
    warnings: normalized ? normalized.warnings : [],
    resolved_styles: normalized
      ? resolveStyleTheme(normalized.theme)
      : ({} as Record<ChartStyleType, ChartStyle>),
  };
}

export function themeWarningCodes(theme: unknown): ThemeWarning[] {
  const normalized = normalizeStyleTheme(theme);
  return normalized ? themeContrastWarnings(normalized.theme) : [];
}
