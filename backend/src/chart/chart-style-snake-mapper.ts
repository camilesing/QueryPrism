// chart-style snake mappers — pure functions, applied in the controllers
// (protects the service specs).
import type { ChartStylePreset } from '@prisma/client';
import { RequestContext } from '../common/context/request-context';
import { ADMIN_UID } from '../auth/admin.guard';

/** A saved style as the admin UI reads it. `can_write` lets the list hide
 *  edit/delete for presets of other members. */
export interface ChartStylePresetSnake {
  id: number;
  name: string;
  chart_type: string;
  style: unknown;
  create_by: number;
  can_write: boolean;
  create_time: number;
  update_time: number;
}

export function toPresetSnake(row: ChartStylePreset): ChartStylePresetSnake {
  const user = RequestContext.getUser();
  const canWrite =
    !!user &&
    (row.createBy === user.id ||
      user.id === ADMIN_UID ||
      (user.weight ?? 0) !== 0);
  return {
    id: row.id,
    name: row.name,
    chart_type: row.chartType,
    style: row.style,
    create_by: row.createBy,
    can_write: canWrite,
    create_time: row.createdAt.getTime(),
    update_time: row.updatedAt.getTime(),
  };
}
