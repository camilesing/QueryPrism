// cors-options spec — the options run through the SAME cors middleware Nest's
// Express adapter installs (enableCors), against real preflight requests, so
// the pinned header / method lists are proven end to end (FUZZ-03).
import { ExpressAdapter } from '@nestjs/platform-express';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  ALLOWED_METHODS,
  ALLOWED_REQUEST_HEADERS,
  buildCorsOptions,
} from './cors-options';

function api(
  isOriginAllowed: (o: string) => Promise<boolean> = () =>
    Promise.resolve(false),
) {
  const adapter = new ExpressAdapter();
  adapter.enableCors(
    buildCorsOptions({
      staticOrigins: ['http://admin.test'],
      isOriginAllowed,
    }),
  );
  adapter.initHttpServer();
  return request(adapter.getHttpServer<App>());
}

describe('cors options (FUZZ-03: pinned headers / methods)', () => {
  const preflight = (
    headers: Record<string, string>,
    isOriginAllowed?: (o: string) => Promise<boolean>,
  ) => api(isOriginAllowed).options('/').set(headers);

  it('allows the request headers the product sends', async () => {
    const res = await preflight({
      Origin: 'http://admin.test',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers':
        'x-queryprism-token, content-type, Mcp-Session-Id, Authorization',
    });
    expect(res.status).toBe(204);
    const allowed = String(res.headers['access-control-allow-headers'])
      .toLowerCase()
      .split(/\s*,\s*/);
    for (const h of [
      'x-queryprism-token',
      'content-type',
      'mcp-session-id',
      'authorization',
    ]) {
      expect(allowed).toContain(h);
    }
  });

  it('does not reflect a header the product never sends', async () => {
    const res = await preflight({
      Origin: 'http://admin.test',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'X-Custom-Evil',
    });
    expect(res.status).toBe(204);
    expect(
      String(res.headers['access-control-allow-headers'] ?? '').toLowerCase(),
    ).not.toContain('x-custom-evil');
  });

  it('advertises only the pinned methods, whatever the preflight asks for', async () => {
    const res = await preflight({
      Origin: 'http://admin.test',
      'Access-Control-Request-Method': 'TRACE',
    });
    const methods = String(
      res.headers['access-control-allow-methods'] ?? '',
    ).toUpperCase();
    expect(methods).not.toContain('TRACE');
    expect(methods).toContain('POST');
  });

  it('still decides the origin: static list yes, assistant domain by lookup, failure closed', async () => {
    const direct = await preflight({
      Origin: 'http://admin.test',
      'Access-Control-Request-Method': 'GET',
    });
    expect(direct.headers['access-control-allow-origin']).toBe(
      'http://admin.test',
    );
    const viaLookup = await preflight(
      { Origin: 'https://embed.test', 'Access-Control-Request-Method': 'GET' },
      () => Promise.resolve(true),
    );
    expect(viaLookup.headers['access-control-allow-origin']).toBe(
      'https://embed.test',
    );
    const closed = await preflight(
      { Origin: 'https://evil.test', 'Access-Control-Request-Method': 'GET' },
      () => Promise.reject(new Error('db down')),
    );
    expect(closed.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('lists only what the product uses', () => {
    expect(ALLOWED_METHODS).not.toContain('TRACE');
    expect(ALLOWED_METHODS).not.toContain('HEAD');
    for (const h of ALLOWED_REQUEST_HEADERS) {
      expect(h).toMatch(/^[A-Za-z0-9-]+$/);
    }
  });
});
