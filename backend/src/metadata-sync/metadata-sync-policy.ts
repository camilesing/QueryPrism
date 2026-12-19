// Pure policy for external metadata sync (MetaDataImprove M5): source
// validation + auth/payload helpers. No Nest/Prisma imports so the rules are
// unit-testable in isolation — the services own persistence and HTTP.

import { CronTime } from 'cron';

// The vocabularies live in common/constants (the DTO validates against them
// without importing this business module); re-exported here for callers.
import type { SyncAuth } from '../common/constants/governed-vocab';
export {
  SYNC_KINDS,
  SYNC_TARGETS,
  SYNC_HTTP_METHODS,
} from '../common/constants/governed-vocab';
export type {
  SyncAuth,
  SyncHttpMethod,
  SyncKind,
  SyncTarget,
} from '../common/constants/governed-vocab';

/** Same batch ceiling as the /meta/* push endpoints. */
export const SYNC_MAX_ROWS = 5000;
/** Per-run failure detail cap (the run row keeps counts regardless). */
export const SYNC_MAX_FAILURES = 50;
/** One pull must finish within this window. */
export const SYNC_TIMEOUT_MS = 30_000;

/** Only http(s) endpoints are allowed (admin-configured; no file/other).
 *  Loopback/private hosts stay allowed on purpose — internal APIs are a
 *  supported sync target and workspace admins already configure datasource
 *  connections. Link-local / cloud-metadata addresses are rejected: reaching
 *  them is never a legitimate metadata pull and can expose instance
 *  credentials. Redirects are refused by the fetch service (header replay). */
export function isValidEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    let host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    // An IPv4-mapped IPv6 literal (`::ffff:a9fe:a9fe`) is the same address as
    // the dotted quad — unwrap it or the link-local prefix check is bypassed.
    const mapped = /^::ffff:(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
    if (mapped) host = mapped.slice(1).join('.');
    if (host === '0.0.0.0' || host === '::' || host === '169.254.169.254') {
      return false;
    }
    if (host.startsWith('169.254.') || host.startsWith('fe80:')) return false;
    if (host.startsWith('::ffff:')) return false; // hex form of a mapped literal
    // AWS IMDS over IPv6, Alibaba Cloud IMDS + common metadata hostnames.
    if (host === 'fd00:ec2::254' || host === '100.100.100.200') return false;
    if (host === 'metadata.google.internal' || host === 'metadata.goog') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Validate a cron expression without scheduling it. */
export function isValidCron(expr: string): boolean {
  try {
    new CronTime(expr);
    return true;
  } catch {
    return false;
  }
}

export function isValidAuth(auth: unknown): boolean {
  if (auth == null) return true;
  if (typeof auth !== 'object' || Array.isArray(auth)) return false;
  const a = auth as { headers?: unknown; token?: unknown };
  if (a.token !== undefined && typeof a.token !== 'string') return false;
  if (a.headers !== undefined) {
    if (
      a.headers == null ||
      typeof a.headers !== 'object' ||
      Array.isArray(a.headers)
    ) {
      return false;
    }
    for (const [, value] of Object.entries(a.headers)) {
      if (typeof value !== 'string') return false;
    }
  }
  return true;
}

/** Merge the stored auth config into request headers. Never logged. */
export function authHeaders(
  auth: SyncAuth | null | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (auth?.headers) {
    for (const [key, value] of Object.entries(auth.headers)) {
      if (key.trim() && typeof value === 'string') headers[key] = value;
    }
  }
  const token = typeof auth?.token === 'string' ? auth.token.trim() : '';
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** Accept the /meta-compatible top-level array, or a {data:[...]} / {rows:[...]}
 *  wrapper (both common pull API shapes). Returns null when neither matches. */
export function extractSyncRows(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload as unknown[];
  if (
    payload != null &&
    typeof payload === 'object' &&
    !Array.isArray(payload)
  ) {
    const obj = payload as { data?: unknown; rows?: unknown };
    if (Array.isArray(obj.data)) return obj.data as unknown[];
    if (Array.isArray(obj.rows)) return obj.rows as unknown[];
  }
  return null;
}

/** Keep a failure reason short enough for the audit/run log. */
export function syncErrorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.length > 1000 ? `${raw.slice(0, 997)}...` : raw;
}
