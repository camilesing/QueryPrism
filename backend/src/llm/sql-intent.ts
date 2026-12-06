// sql-intent — the optional `intent` object of a generate_sql result: the
// model's own declaration of what its SQL does. It is a CONTRACT between the
// model and the deterministic cross-check (chat/sql-intent-verify.ts), not a
// source of truth — see that module for the known limitations.
export interface SqlIntent {
  /** Row cap the query is meant to return. */
  top_n?: number;
  /** Inclusive date bounds (YYYY-MM-DD). */
  time_range?: { start?: string; end?: string };
  /** hour | day | week | month | quarter | year */
  time_grain?: string;
  /** The query compares two time windows. */
  comparison?: boolean;
  /** Columns the outer query groups by. */
  group_by?: string[];
}

/** Defensive parse of the raw `intent` member; null when absent or unusable
 *  (a malformed intent never fails the round — it only skips the checks). */
export function parseSqlIntent(raw: unknown): SqlIntent | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const o = raw as Record<string, unknown>;
  const intent: SqlIntent = {};
  if (typeof o.top_n === 'number' && Number.isFinite(o.top_n) && o.top_n >= 0) {
    intent.top_n = Math.floor(o.top_n);
  }
  if (o.time_range != null && typeof o.time_range === 'object') {
    const range = o.time_range as Record<string, unknown>;
    const start = typeof range.start === 'string' ? range.start : undefined;
    const end = typeof range.end === 'string' ? range.end : undefined;
    if (start || end) intent.time_range = { start, end };
  }
  if (typeof o.time_grain === 'string' && o.time_grain.trim()) {
    intent.time_grain = o.time_grain.trim().toLowerCase();
  }
  if (o.comparison === true) intent.comparison = true;
  if (
    Array.isArray(o.group_by) &&
    o.group_by.every((g) => typeof g === 'string')
  ) {
    intent.group_by = o.group_by.filter((g) => g.trim() !== '');
  }
  return Object.keys(intent).length > 0 ? intent : null;
}
