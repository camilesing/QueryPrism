// Pure request-parsing helpers for the g2-ssr HTTP server. They live outside
// server.ts so they can be unit-tested without binding a port.
import type http from 'node:http';
import type { G2Spec } from './render';

/** Parse the request URL against the Host header. `new URL()` throws on a
 *  malformed Host (e.g. `[`); inside the async request listener that
 *  rejection would be unhandled and take the whole process down, so callers
 *  get null here and answer 400 instead. */
export function parseRequestUrl(
  requestUrl: string | undefined,
  host: string | undefined,
): URL | null {
  try {
    return new URL(requestUrl ?? '/', `http://${host ?? 'localhost'}`);
  } catch {
    return null;
  }
}

/** Hosts the service answers to (IMG-02: any Host used to be accepted — a
 *  DNS-rebinding page could read /images/*). The hostname without its port
 * must be one of these; `G2_SSR_HOSTS` (comma-separated) widens the list —
 * the backend's G2SsrClient calls it as `localhost:3001` / `127.0.0.1:3001`. */
export const DEFAULT_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export function allowedHosts(env: string | undefined): string[] {
  const extra = (env ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);
  return [...DEFAULT_HOSTS, ...extra];
}

/** `Host: name:port` → the name (IPv6 brackets kept, as in the allowlist). */
export function hostnameOf(host: string | undefined): string {
  const value = (host ?? '').trim().toLowerCase();
  if (value.startsWith('[')) {
    return /^\[[^\]]+\]/.exec(value)?.[0] ?? value;
  }
  return value.split(':')[0] ?? '';
}

export function isAllowedHost(
  host: string | undefined,
  allowed: readonly string[],
): boolean {
  return allowed.includes(hostnameOf(host));
}

/** A body the client got wrong (IMG-02: not JSON, no spec object) — 400,
 *  where it used to fall into the 500 branch with a SyntaxError text. */
export class InvalidBodyError extends Error {
  readonly status = 400;
}

export interface RenderRequestBody {
  spec: G2Spec;
  width: number;
  height: number;
}

/** `POST /render` body → the render input, with every client-side mistake
 *  answered as InvalidBodyError (same defaults as renderChart). */
export function parseRenderBody(raw: string): RenderRequestBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidBodyError('invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidBodyError('body must be a JSON object');
  }
  const body = parsed as { spec?: unknown; width?: unknown; height?: unknown };
  const spec = body.spec as G2Spec | undefined;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new InvalidBodyError('spec is required');
  }
  if (typeof spec.type !== 'string' || spec.type.length === 0) {
    throw new InvalidBodyError('spec.type is required');
  }
  return {
    spec,
    width: (body.width as number | undefined) ?? 640,
    height: (body.height as number | undefined) ?? 480,
  };
}

/** A G2 spec is a few KB; payloads that embed data rows stay far below this. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export const MIN_CANVAS = 64;
export const MAX_CANVAS = 4096;

/** Canvas dimensions must be integers within [MIN_CANVAS, MAX_CANVAS]. The
 *  renderer scales by the device pixel ratio, so the largest accepted canvas
 *  (4096²) still costs ~270 MB; node-canvas itself would allow 32767², which
 *  measured at 3 GB RSS and a render that outlasted the caller's timeout. */
export function isCanvasSizeOk(width: number, height: number): boolean {
  return [width, height].every(
    (n) => Number.isInteger(n) && n >= MIN_CANVAS && n <= MAX_CANVAS,
  );
}

export class BodyTooLargeError extends Error {
  readonly status = 413;
  constructor() {
    super('request body too large');
  }
}

/** The HTTP status of a failed POST /render. The client's own mistakes carry
 *  their 4xx (BodyTooLargeError 413, InvalidBodyError 400), a render that
 *  outlasted its timeout is 504 (RenderTimeoutError), and anything else — a
 *  disk that would not take the PNG, an unexpected throw in the renderer —
 *  is OURS: 500. The fallback used to answer 400, so a broken server read as
 *  a bad request to the client and to every alert on 5xx (IMG-02). */
export function renderErrorStatus(e: unknown): number {
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : 500;
}

/** Buffer the request body up to `maxBytes`; beyond that the promise rejects
 *  with BodyTooLargeError and the rest of the body is drained unread, so the
 *  413 still reaches the client and the keep-alive socket stays usable. */
export function readBody(
  req: http.IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        chunks.length = 0;
        reject(new BodyTooLargeError());
        req.removeListener('data', onData);
        req.resume();
        return;
      }
      chunks.push(c);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
