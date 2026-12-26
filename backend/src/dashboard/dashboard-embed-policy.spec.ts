import {
  ContentRateLimiter,
  EMBED_CONTENT_MAX_REQUESTS,
  EMBED_SESSION_TTL_MS,
  EMBED_TOKEN_BYTES,
  PasswordAttemptLimiter,
  embedSigningSecret,
  embedState,
  isOriginAllowed,
  newEmbedToken,
  normalizeOrigin,
  parseOrigins,
  sessionExpiry,
  stripEmbedFilters,
  stripEmbedViewInfo,
  tokensMatch,
} from './dashboard-embed-policy';

describe('stripEmbedFilters', () => {
  it('keeps what the page draws the controls from and drops optionSql', () => {
    expect(
      stripEmbedFilters([
        {
          id: 'f1',
          name: 'region',
          label: 'R',
          type: 'enum',
          required: true,
          default: 'east',
          optionSql: { datasource: 4, sql: 'SELECT 1' },
        },
        { name: 'd', label: 'D', type: 'date_range', default: 'last_7_days' },
        'junk',
        null,
      ]),
    ).toEqual([
      {
        id: 'f1',
        name: 'region',
        label: 'R',
        type: 'enum',
        required: true,
        default: 'east',
        dynamic: true,
      },
      { name: 'd', label: 'D', type: 'date_range', default: 'last_7_days' },
    ]);
    expect(
      JSON.stringify(
        stripEmbedFilters([{ name: 'x', optionSql: { sql: 'secret' } }]),
      ),
    ).not.toContain('secret');
    expect(stripEmbedFilters(null)).toEqual([]);
  });

  it('marks only the filters that had an option SQL as dynamic', () => {
    expect(
      stripEmbedFilters([
        { name: 'dyn', type: 'enum', optionSql: { datasource: 1, sql: 's' } },
        { name: 'st', type: 'enum', options: [{ value: 'a' }] },
        { name: 'none', type: 'enum', optionSql: 'junk' },
        { name: 't', type: 'text' },
      ]).map((f) => {
        const { name, dynamic } = f as Record<string, unknown>;
        return [name, dynamic];
      }),
    ).toEqual([
      ['dyn', true],
      ['st', undefined],
      ['none', undefined],
      ['t', undefined],
    ]);
  });
});

describe('dashboard-embed-policy', () => {
  const now = new Date('2026-12-10T00:00:00Z');

  it('reads the state of a link (missing / disabled / expired / active)', () => {
    expect(embedState(null, now)).toBe('missing');
    expect(embedState({ status: 'disabled', expiresAt: null }, now)).toBe(
      'disabled',
    );
    // expiry is inclusive at the instant itself
    expect(
      embedState({ status: 'active', expiresAt: new Date(now.getTime()) }, now),
    ).toBe('expired');
    expect(
      embedState(
        { status: 'active', expiresAt: new Date(now.getTime() + 1000) },
        now,
      ),
    ).toBe('active');
    expect(embedState({ status: 'active', expiresAt: null }, now)).toBe(
      'active',
    );
  });

  it('mints unguessable URL-safe tokens and derives a separate signing secret', () => {
    const a = newEmbedToken();
    const b = newEmbedToken();
    expect(a).toHaveLength(Math.ceil((EMBED_TOKEN_BYTES * 4) / 3));
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    const s1 = embedSigningSecret('jwt-secret');
    expect(s1).toBe(embedSigningSecret('jwt-secret'));
    expect(s1).toHaveLength(64);
    expect(s1).not.toBe('jwt-secret');
    expect(embedSigningSecret('other')).not.toBe(s1);
  });

  it('caps a session at the TTL and at the link expiry', () => {
    expect(sessionExpiry(null, now).getTime()).toBe(
      now.getTime() + EMBED_SESSION_TTL_MS,
    );
    const soon = new Date(now.getTime() + 60_000);
    expect(sessionExpiry(soon, now)).toEqual(soon);
    const later = new Date(now.getTime() + EMBED_SESSION_TTL_MS * 2);
    expect(sessionExpiry(later, now).getTime()).toBe(
      now.getTime() + EMBED_SESSION_TTL_MS,
    );
  });

  it('compares path tokens without leaking by timing or length', () => {
    expect(tokensMatch('abc', 'abc')).toBe(true);
    expect(tokensMatch('abc', 'abd')).toBe(false);
    expect(tokensMatch('abc', 'ab')).toBe(false);
  });

  it('accepts only real http(s) origins and parses the stored whitelist', () => {
    expect(normalizeOrigin('https://Example.com:8443')).toBe(
      'https://example.com:8443',
    );
    expect(normalizeOrigin('http://localhost:5173/')).toBe(
      'http://localhost:5173',
    );
    expect(normalizeOrigin('https://example.com')).toBe('https://example.com');
    expect(normalizeOrigin('https://example.com/path')).toBeNull();
    expect(normalizeOrigin('https://example.com/?x=1')).toBeNull();
    expect(normalizeOrigin('https://u:p@example.com')).toBeNull();
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('example.com')).toBeNull();
    expect(normalizeOrigin('file:///tmp')).toBeNull();
    expect(parseOrigins(' https://a.com ; http://b.com:8080,, bad')).toEqual([
      'https://a.com',
      'http://b.com:8080',
    ]);
    expect(parseOrigins(null)).toEqual([]);
    expect(parseOrigins('   ')).toEqual([]);
    expect(isOriginAllowed(['https://a.com'], 'https://a.com')).toBe(true);
    expect(isOriginAllowed(['https://a.com'], 'https://A.com/')).toBe(false);
  });

  it('strips the stored SQL / datasource of every component from the view info', () => {
    const view = {
      c1: {
        id: 'c1',
        sql: 'SELECT secret FROM t',
        datasource: 3,
        sourceId: 1,
        chart: { type: 'line' },
        data: { data: [{ a: 1 }] },
      },
      c2: { id: 'c2', title: 'text' },
    };
    expect(stripEmbedViewInfo(view)).toEqual({
      c1: { id: 'c1', chart: { type: 'line' }, data: { data: [{ a: 1 }] } },
      c2: { id: 'c2', title: 'text' },
    });
    expect(stripEmbedViewInfo(null)).toBeNull();
    expect(stripEmbedViewInfo([1])).toEqual([1]);
  });

  it("replaces a failed component's raw execution error on the public surface", () => {
    const view = {
      c1: {
        chart: { type: 'line' },
        status: 'failed',
        // driver text: SQL fragments, table and role names
        message: 'relation "secret_t" does not exist (role qp_ro)',
      },
      c2: { status: 'success', message: '' },
    };
    expect(stripEmbedViewInfo(view, 'unavailable')).toEqual({
      c1: { chart: { type: 'line' }, status: 'failed', message: 'unavailable' },
      c2: { status: 'success', message: '' },
    });
    // without a replacement text the message is still blanked
    expect(stripEmbedViewInfo(view)).toMatchObject({
      c1: { status: 'failed', message: '' },
    });
  });

  it('locks a link after the configured wrong attempts, then forgets', () => {
    const limiter = new PasswordAttemptLimiter({
      maxAttempts: 3,
      windowMs: 1000,
      lockMs: 500,
    });
    const t0 = 1_000_000;
    limiter.recordFailure('k', t0);
    limiter.recordFailure('k', t0 + 10);
    expect(limiter.isLocked('k', t0 + 20)).toBe(false);
    limiter.recordFailure('k', t0 + 20);
    expect(limiter.isLocked('k', t0 + 30)).toBe(true);
    // a locked key ignores further failures; another key is independent
    limiter.recordFailure('k', t0 + 40);
    expect(limiter.isLocked('other', t0 + 40)).toBe(false);
    // the lock expires
    expect(limiter.isLocked('k', t0 + 600)).toBe(false);
    // a window that fully aged out without a lock is forgotten on the next
    // failure of ANY key (no unbounded growth from abandoned links)
    expect(limiter.size).toBe(0);
    limiter.recordFailure('abandoned', t0);
    limiter.recordFailure('other', t0 + 5000);
    expect(limiter.size).toBe(1);
    // failures older than the window do not add up to a lock
    const slow = new PasswordAttemptLimiter({
      maxAttempts: 2,
      windowMs: 100,
      lockMs: 500,
    });
    slow.recordFailure('s', t0);
    slow.recordFailure('s', t0 + 500);
    expect(slow.isLocked('s', t0 + 501)).toBe(false);
    slow.recordFailure('s', t0 + 502);
    expect(slow.isLocked('s', t0 + 503)).toBe(true);
    slow.reset('s');
    expect(slow.isLocked('s', t0 + 504)).toBe(false);
  });

  it('throttles content reads per key over a sliding window, then recovers', () => {
    const limiter = new ContentRateLimiter({ maxRequests: 3, windowMs: 1000 });
    const t0 = 1_000_000;
    expect(limiter.allow('a', t0)).toBe(true);
    expect(limiter.allow('a', t0 + 10)).toBe(true);
    expect(limiter.allow('a', t0 + 20)).toBe(true);
    // the fourth read inside the window is refused — and not counted
    expect(limiter.allow('a', t0 + 30)).toBe(false);
    expect(limiter.allow('a', t0 + 40)).toBe(false);
    // another key has its own budget
    expect(limiter.allow('b', t0 + 40)).toBe(true);
    // the first hit left the window: one more read fits, the next does not
    expect(limiter.allow('a', t0 + 1000)).toBe(true);
    expect(limiter.allow('a', t0 + 1005)).toBe(false);
    expect(limiter.size).toBe(2);
    // keys whose every hit left the window are forgotten
    limiter.allow('c', t0 + 5000);
    expect(limiter.size).toBe(1);
    // the shipped default budget
    expect(EMBED_CONTENT_MAX_REQUESTS).toBe(60);
  });
});
