// dashboard-embed-policy — the pure rules of a dashboard embed link (an
// iframe URL to ONE dashboard): the link state, the parent-origin whitelist,
// the session lifetime, the token / signing secrets, the password attempt
// limiter and the content rate limiter. No Nest / Prisma — unit-testable.
//
// Security model (the "basic auth" of an embed link):
//   - token: the public id in the URL — unguessable (24 random bytes);
//   - passwordHash (bcrypt, null = no password): the viewer's credential;
//   - expiresAt (null = never) + status: expiry and revocation;
//   - domain: optional parent-page origins allowed to embed the link. A server
//     cannot learn who framed a document, so the embed page proves its parent
//     with a postMessage handshake and withholds everything until that origin
//     passes this whitelist;
//   - sessions are JWTs signed with a secret DERIVED from the login JWT
//     secret, so an embed token is rejected by every JwtAuthGuard route and a
//     login JWT by the embed guard; every request re-reads the link row
//     (disabled / expired / sessionVersion bumped → the session is dead).
//
// Known limitations: both limiters are in-process (per instance); a
// link without a password is readable by anyone holding the URL; the origin
// handshake stops third-party pages from re-embedding the link, not a host
// that proxies both the page and the API.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Public link id in the URL: 24 random bytes → 32 base64url chars. */
export const EMBED_TOKEN_BYTES = 24;
/** A session lives at most 12h and never past the link's expiresAt. */
export const EMBED_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** JWT claim binding a session to this surface — and to no other guard. */
export const EMBED_PURPOSE = 'dashboard_embed';

/** Most parent origins one link may whitelist. */
export const EMBED_ORIGINS_MAX = 10;
/** Content reads one link may serve per window. The embed page loads once
 *  (no auto-refresh), so this is far above a viewer's traffic and far below
 *  a crawler's. */
export const EMBED_CONTENT_MAX_REQUESTS = 60;
export const EMBED_CONTENT_WINDOW_MS = 60_000;

export type EmbedLinkState = 'missing' | 'disabled' | 'expired' | 'active';

/** State of a link at `now`: a missing row reads as 'missing' so callers map
 *  unknown and deleted tokens exactly like disabled ones. */
export function embedState(
  link: { status: string; expiresAt: Date | null } | null,
  now: Date = new Date(),
): EmbedLinkState {
  if (!link) return 'missing';
  if (link.status !== 'active') return 'disabled';
  if (link.expiresAt != null && link.expiresAt.getTime() <= now.getTime()) {
    return 'expired';
  }
  return 'active';
}

export function newEmbedToken(): string {
  return randomBytes(EMBED_TOKEN_BYTES).toString('base64url');
}

/** The signing secret of embed sessions — DERIVED from the login JWT secret
 *  (no extra configuration): tokens of the two surfaces never validate on
 *  each other's guard, whichever secret the deployment uses. */
export function embedSigningSecret(jwtSecret: string): string {
  return createHmac('sha256', jwtSecret)
    .update('queryprism:' + EMBED_PURPOSE)
    .digest('hex');
}

/** When a session issued now ends: the TTL, capped by the link's expiry. */
export function sessionExpiry(
  linkExpiresAt: Date | null,
  now: Date = new Date(),
): Date {
  const ttl = new Date(now.getTime() + EMBED_SESSION_TTL_MS);
  if (linkExpiresAt != null && linkExpiresAt.getTime() < ttl.getTime()) {
    return new Date(linkExpiresAt);
  }
  return ttl;
}

/** Constant-time equality of two same-length strings (false otherwise). */
export function tokensMatch(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Normalize one parent origin ("https://example.com:8443"), or null when it
 *  is not an origin: only http/https, no path, query, hash or credentials. */
export function normalizeOrigin(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return null;
  }
  return url.origin.toLowerCase();
}

/** The whitelist stored on a link (comma / semicolon separated) as origins. */
export function parseOrigins(domain: string | null | undefined): string[] {
  return (domain ?? '')
    .split(/[,;]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map(normalizeOrigin)
    .filter((origin): origin is string => origin !== null);
}

/** The canvas view info without what only the server needs: the stored SQL
 *  and the datasource id behind every component never reach the embed page
 *  (the page draws the refreshed rows the server already inlined), and a
 *  failed component reports `failedMessage` instead of the raw execution
 *  error — driver text can quote SQL fragments, table and role names, and the
 *  embed viewer may be anonymous. */
export function stripEmbedViewInfo(
  viewInfo: unknown,
  failedMessage = '',
): unknown {
  if (!viewInfo || typeof viewInfo !== 'object' || Array.isArray(viewInfo)) {
    return viewInfo;
  }
  const HIDDEN = new Set(['sql', 'datasource', 'sourceId']);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(
    viewInfo as Record<string, unknown>,
  )) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      out[key] = value;
      continue;
    }
    const component = Object.fromEntries(
      Object.entries(value as Record<string, unknown>).filter(
        ([k]) => !HIDDEN.has(k),
      ),
    );
    if (component.status === 'failed') component.message = failedMessage;
    out[key] = component;
  }
  return out;
}

/** The filter definitions of an embed content: what the page needs to draw
 *  the controls (name / label / type / default / static options) and never the
 *  `optionSql` — dynamic options are fetched through the link's own
 *  filter_options route, so no stored SQL reaches the anonymous page. A filter
 *  that HAS an option SQL is marked `dynamic: true` instead: the page cannot
 *  tell a dynamic enum from a static one with no options once the SQL is gone,
 *  and without the marker it never asked for the options. */
export function stripEmbedFilters(filters: unknown): unknown[] {
  if (!Array.isArray(filters)) return [];
  const KEEP = [
    'id',
    'name',
    'label',
    'type',
    'required',
    'default',
    'multiple',
    'options',
  ];
  return filters
    .filter((f) => f && typeof f === 'object' && !Array.isArray(f))
    .map((raw) => {
      const f = raw as Record<string, unknown>;
      const out = Object.fromEntries(
        KEEP.filter((k) => f[k] !== undefined).map((k) => [k, f[k]]),
      );
      if (f.optionSql && typeof f.optionSql === 'object') out.dynamic = true;
      return out;
    });
}

export function isOriginAllowed(allowed: string[], origin: string): boolean {
  return allowed.includes(origin.trim().toLowerCase());
}

/** In-memory throttle of wrong passwords, per link. Known limitation: one
 *  process — behind several instances each one counts for itself. */
export class PasswordAttemptLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly lockedAt = new Map<string, number>();

  constructor(
    private readonly opts = {
      maxAttempts: 10,
      windowMs: 10 * 60_000,
      lockMs: 5 * 60_000,
    },
  ) {}

  isLocked(key: string, now: number = Date.now()): boolean {
    const locked = this.lockedAt.get(key);
    if (locked === undefined) return false;
    if (now - locked >= this.opts.lockMs) {
      this.lockedAt.delete(key);
      this.failures.delete(key);
      return false;
    }
    return true;
  }

  /** Drop every failure window that fully aged out without reaching the lock.
   *  A link that sees 1..maxAttempts-1 wrong passwords and is then abandoned
   *  (or deleted) kept its timestamps forever; the content limiter prunes on
   *  every call, this one only on lock expiry. */
  prune(now: number = Date.now()): void {
    for (const [key, ats] of this.failures) {
      if (ats.every((at) => now - at >= this.opts.windowMs)) {
        this.failures.delete(key);
      }
    }
  }

  /** Count one wrong password; the maxAttempts-th failure locks the key. */
  recordFailure(key: string, now: number = Date.now()): void {
    if (this.isLocked(key, now)) return;
    this.prune(now);
    const recent = (this.failures.get(key) ?? []).filter(
      (at) => now - at < this.opts.windowMs,
    );
    recent.push(now);
    if (recent.length >= this.opts.maxAttempts) {
      this.lockedAt.set(key, now);
      this.failures.delete(key);
      return;
    }
    this.failures.set(key, recent);
  }

  reset(key: string): void {
    this.failures.delete(key);
    this.lockedAt.delete(key);
  }

  get size(): number {
    return this.failures.size + this.lockedAt.size;
  }
}

/** In-memory sliding-window throttle of content reads, per LINK (not per
 *  session: a link without a password mints a session to anyone, so a
 *  per-session budget would reset with every new session). Every content
 *  read re-runs the dashboard's stored SQL, so this is what keeps an
 *  anonymous URL from driving the business database. Known limitation: one
 *  process — behind several instances each one counts for itself. */
export class ContentRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly opts = {
      maxRequests: EMBED_CONTENT_MAX_REQUESTS,
      windowMs: EMBED_CONTENT_WINDOW_MS,
    },
  ) {}

  /** Count one read; false (and not counted) once the key spent its budget
   *  in the window. Keys whose every hit left the window are forgotten, so
   *  the map stays bounded by the links read in the last window. */
  allow(key: string, now: number = Date.now()): boolean {
    for (const [k, ats] of this.hits) {
      if (ats.every((at) => now - at >= this.opts.windowMs))
        this.hits.delete(k);
    }
    const recent = (this.hits.get(key) ?? []).filter(
      (at) => now - at < this.opts.windowMs,
    );
    if (recent.length >= this.opts.maxRequests) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }

  get size(): number {
    return this.hits.size;
  }
}
