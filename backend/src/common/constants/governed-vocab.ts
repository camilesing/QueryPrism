// Shared vocabulary of the governed dictionaries (metrics, data standards,
// metadata sync). Lives in common/ so the DTOs can validate against it
// without importing a business module (common → business is banned by the
// eslint layering rule); the policy modules re-export these names, so
// business code keeps importing them from its own policy module.
export const METRIC_KINDS = [
  'atomic',
  'modifier',
  'period',
  'derived',
  'composite',
] as const;
export type MetricKind = (typeof METRIC_KINDS)[number];

export const STANDARD_KINDS = ['unit', 'naming'] as const;
export type StandardKind = (typeof STANDARD_KINDS)[number];

export const UNIT_CATEGORIES = ['currency', 'count', 'time', 'other'] as const;

export const NAMING_CATEGORIES = [
  'business_noun',
  'table_root',
  'field_root',
] as const;

export const SYNC_KINDS = ['HTTP_API', 'MCP'] as const;
export type SyncKind = (typeof SYNC_KINDS)[number];

export const SYNC_TARGETS = ['semantic', 'metric', 'standard'] as const;
export type SyncTarget = (typeof SYNC_TARGETS)[number];

export const SYNC_HTTP_METHODS = ['GET', 'POST'] as const;
export type SyncHttpMethod = (typeof SYNC_HTTP_METHODS)[number];

export interface SyncAuth {
  /** Extra request headers, e.g. X-API-Key. */
  headers?: Record<string, string>;
  /** Convenience: sent as Authorization: Bearer <token>. */
  token?: string;
}
