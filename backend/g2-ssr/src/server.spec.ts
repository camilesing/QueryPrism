// Request-parsing guards of the g2-ssr HTTP server (no port is bound here).
import { PassThrough } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import {
  BodyTooLargeError,
  DEFAULT_HOSTS,
  InvalidBodyError,
  allowedHosts,
  isAllowedHost,
  isCanvasSizeOk,
  parseRenderBody,
  parseRequestUrl,
  readBody,
  renderErrorStatus,
} from './http-utils';
import { RenderTimeoutError } from './render';

describe('g2-ssr request parsing', () => {
  it('returns null for a malformed Host header instead of throwing', () => {
    // `new URL()` throws on this input; inside the async request listener the
    // unhandled rejection used to terminate the process.
    expect(parseRequestUrl('/healthz', '[')).toBeNull();
    expect(parseRequestUrl('/healthz', 'example.com')?.pathname).toBe(
      '/healthz',
    );
    expect(parseRequestUrl(undefined, undefined)?.pathname).toBe('/');
  });

  it('bounds the canvas size to integers within the allowed range', () => {
    // node-canvas accepts up to 32767²: 3 GB RSS and a render the caller never
    // sees. The backend only uses the defaults (640×480).
    expect(isCanvasSizeOk(640, 480)).toBe(true);
    expect(isCanvasSizeOk(64, 4096)).toBe(true);
    expect(isCanvasSizeOk(32767, 32767)).toBe(false);
    expect(isCanvasSizeOk(640.5, 480)).toBe(false);
    expect(isCanvasSizeOk(0, 480)).toBe(false);
  });
});

describe('g2-ssr Host allowlist (IMG-02)', () => {
  it('accepts the local names with any port and refuses everything else', () => {
    const allowed = allowedHosts(undefined);
    for (const host of [
      'localhost:3001',
      '127.0.0.1:3001',
      'LOCALHOST',
      '[::1]:3001',
    ]) {
      expect(isAllowedHost(host, allowed)).toBe(true);
    }
    for (const host of [
      'evil.com:3001',
      'evil.com',
      'localhost.evil.com',
      '127.0.0.1.evil.com',
      '',
      undefined,
      '[',
    ]) {
      expect(isAllowedHost(host, allowed)).toBe(false);
    }
  });

  it('widens the list through G2_SSR_HOSTS (trimmed, case-insensitive)', () => {
    const allowed = allowedHosts(' g2.internal , 10.0.0.5,,');
    expect(isAllowedHost('g2.internal:3001', allowed)).toBe(true);
    expect(isAllowedHost('10.0.0.5', allowed)).toBe(true);
    expect(isAllowedHost('10.0.0.6', allowed)).toBe(false);
    expect(allowed).toHaveLength(DEFAULT_HOSTS.length + 2);
  });
});

describe('g2-ssr render body (IMG-02: client mistakes are 400, not 500)', () => {
  const invalid = (raw: string, message: string) => {
    try {
      parseRenderBody(raw);
      throw new Error('expected a rejection');
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidBodyError);
      expect((e as InvalidBodyError).status).toBe(400);
      expect((e as Error).message).toBe(message);
    }
  };

  it('refuses an empty / non-JSON body and a body that is not an object', () => {
    invalid('', 'invalid JSON body');
    invalid('{not json', 'invalid JSON body');
    invalid('[]', 'body must be a JSON object');
    invalid('null', 'body must be a JSON object');
    invalid('"x"', 'body must be a JSON object');
  });

  it('refuses a missing / non-object / typeless spec', () => {
    invalid('{}', 'spec is required');
    invalid('{"spec":[]}', 'spec is required');
    invalid('{"spec":"line"}', 'spec is required');
    invalid('{"spec":{}}', 'spec.type is required');
    invalid('{"spec":{"type":""}}', 'spec.type is required');
  });

  it('accepts a spec and applies the default size', () => {
    expect(parseRenderBody('{"spec":{"type":"line"}}')).toEqual({
      spec: { type: 'line' },
      width: 640,
      height: 480,
    });
    expect(
      parseRenderBody('{"spec":{"type":"line"},"width":800,"height":600}'),
    ).toMatchObject({ width: 800, height: 600 });
  });
});

describe('g2-ssr render failure status', () => {
  it('answers the client\'s mistakes with their 4xx and a timeout with 504', () => {
    expect(renderErrorStatus(new BodyTooLargeError())).toBe(413);
    expect(renderErrorStatus(new InvalidBodyError('spec is required'))).toBe(
      400,
    );
    expect(renderErrorStatus(new RenderTimeoutError())).toBe(504);
  });

  it('answers an unexpected failure as 500, not as the client\'s 400', () => {
    // a disk that would not take the PNG / an unexpected throw in the renderer
    expect(renderErrorStatus(new Error('EACCES: permission denied'))).toBe(
      500,
    );
    expect(renderErrorStatus(null)).toBe(500);
    expect(renderErrorStatus('boom')).toBe(500);
  });
});

describe('g2-ssr request body', () => {
  it('rejects a body over the cap and stops buffering it', async () => {
    const req = new PassThrough() as unknown as IncomingMessage;
    const pending = readBody(req, 4);
    req.write(Buffer.alloc(5));
    await expect(pending).rejects.toBeInstanceOf(BodyTooLargeError);
    // The rest of the body is drained, so the socket stays in a clean state.
    const ended = new Promise((resolve) => req.once('end', resolve));
    req.end(Buffer.alloc(1024));
    await ended;
  });

  it('resolves the buffered body when it stays within the cap', async () => {
    const req = new PassThrough() as unknown as IncomingMessage;
    const pending = readBody(req, 64);
    req.end(Buffer.from('{"spec":{}}'));
    await expect(pending).resolves.toBe('{"spec":{}}');
  });
});
