// cors-options — the CORS policy of the API, built once at bootstrap.
//
// Origin: the static admin frontend (FRONTEND_URL, the Vite dev origin
// outside production) and every enabled Assistant.domain (embedded pages live
// there). No Origin header (same-origin / non-browser clients) is allowed;
// an unknown origin is refused (fail-closed when the lookup fails).
//
// Headers and methods are PINNED. The cors package reflects whatever a
// preflight asks for (`Access-Control-Request-Headers` /
// `-Method`) unless told otherwise, so a page on an allowed origin could make
// the browser send any header and probe any method (FUZZ-03). Every header the
// frontend, the embedded pages, the API-key guard and the MCP clients send is
// listed here — a new request header must be added in step, or its preflight
// fails.
//
// Known limitations: `exposedHeaders` is left to the cors default, so a
// browser client cannot read Mcp-Session-Id (the MCP clients in use are not
// browsers).
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';

/** Request headers a browser may send. Matched case-insensitively by cors. */
export const ALLOWED_REQUEST_HEADERS: readonly string[] = [
  'Accept',
  'Accept-Language',
  'Authorization',
  'Content-Type',
  'Last-Event-ID',
  'Mcp-Session-Id',
  'MCP-Protocol-Version',
  'QUERYPRISM-EMBEDDED-SIGN',
  'X-QUERYPRISM-TOKEN',
  'X-QUERYPRISM-APIKEY',
  'X-QUERYPRISM-APISECRET',
  'X-QUERYPRISM-EMBED-TOKEN',
  'X-QUERYPRISM-ASSISTANT-TOKEN',
  'X-QUERYPRISM-ASSISTANT-CERTIFICATE',
  'X-QUERYPRISM-ASSISTANT-ONLINE',
  'X-QUERYPRISM-HOST-ORIGIN',
];

/** Methods a preflight may ask for. The API has no HEAD / TRACE routes. */
export const ALLOWED_METHODS: readonly string[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
];

export function buildCorsOptions(deps: {
  /** Origins allowed without a lookup (the admin frontend). */
  staticOrigins: string[];
  /** Assistant.domain lookup — resolves false on failure (fail-closed). */
  isOriginAllowed: (origin: string) => Promise<boolean>;
}): CorsOptions {
  return {
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: string | boolean) => void,
    ) => {
      if (!origin) return callback(null, true); // same-origin / non-browser
      if (deps.staticOrigins.includes(origin)) return callback(null, true);
      deps
        .isOriginAllowed(origin)
        .then((allowed) => callback(null, allowed))
        .catch(() => callback(null, false)); // fail-closed
    },
    allowedHeaders: [...ALLOWED_REQUEST_HEADERS],
    methods: [...ALLOWED_METHODS],
    credentials: true,
  };
}
