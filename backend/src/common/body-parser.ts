// body-parser — the JSON / urlencoded parsers Nest would register itself,
// wrapped so their failures surface as translated 4xx responses. Nest's own
// registration is switched off (`bodyParser: false` at create) and this is
// applied in its place — by main.ts AND the e2e bootstrap, so tests run the
// same parsers as production.
//
// Why (MCPR-03 / FUZZ-03): body-parser's errors are plain errors carrying a
// `type` and the 4xx status they meant. Left alone, Nest's catch-all error
// handler rewrote the JSON SyntaxError into a BadRequestException carrying
// V8's raw parse text, and every other one fell through to the exception
// filter as a 500 with body-parser's English text. Mapping here keeps the
// status and gives all of them a localized message.
//
// Known limitations: the limits are express's defaults (100kb per parser) —
// /api/v1/mcp installs its own 1mb parser in main.ts and answers the JSON-RPC
// parse error itself. The language is read from Accept-Language here (the
// RequestContext middleware runs after the parsers, so tr() alone would fall
// back to the default language).
import { HttpException, type INestApplication } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { tr } from './i18n/translate';
import {
  DEFAULT_LANGUAGE,
  normalizeLanguage,
  type SupportedLanguage,
} from './i18n/language';

/** body-parser's own error: `type` (`entity.too.large`, `entity.parse.failed`,
 *  `charset.unsupported`…) + the 4xx status it meant. */
export function bodyParserError(
  e: unknown,
): { type: string; status: number } | null {
  if (!e || typeof e !== 'object') return null;
  const { type, status } = e as { type?: unknown; status?: unknown };
  if (
    typeof type !== 'string' ||
    !/^(entity|request|encoding|charset)\./.test(type)
  ) {
    return null;
  }
  if (typeof status !== 'number' || status < 400 || status >= 500) return null;
  return { type, status };
}

/** The message of a body-parser failure: over the limit → too large, an
 *  unsupported charset/encoding → 415, anything else → not valid JSON. */
export function bodyParserMessage(
  type: string,
  status: number,
  lang?: SupportedLanguage,
): string {
  if (type === 'entity.too.large') {
    return tr('common.payload_too_large', undefined, lang);
  }
  if (status === 415)
    return tr('common.unsupported_media_type', undefined, lang);
  return tr('common.malformed_json', undefined, lang);
}

const langOf = (req: Request) =>
  normalizeLanguage(
    String(req.headers['accept-language'] ?? '').split(',')[0],
  ) ?? DEFAULT_LANGUAGE;

/** Run a parser; a body-parser failure becomes an HttpException (translated
 *  text + body-parser's status) for the global exception filter. */
const mapped =
  (parser: express.RequestHandler) =>
  (req: Request, res: Response, next: NextFunction) => {
    parser(req, res, (err?: unknown) => {
      const parsed = err ? bodyParserError(err) : null;
      next(
        parsed
          ? new HttpException(
              bodyParserMessage(parsed.type, parsed.status, langOf(req)),
              parsed.status,
            )
          : err,
      );
    });
  };

/** A request body whose declared type none of the parsers reads (text/plain,
 *  application/xml…) is refused up front with 415: a parser skips it, the
 *  route then sees `{}` and answers whatever it does for an empty body — a
 *  500 on a route without a DTO (FUZZ-03). Multipart is left to the
 *  per-route interceptors (FileInterceptor). GET/HEAD/OPTIONS carry no body
 *  here; a request without a Content-Type is left to the parsers too. */
/** The media type without parameters, lowercased (`Application/JSON;
 *  charset=utf-8` → `application/json`). */
export const mimeOf = (contentType: string): string =>
  contentType.split(';')[0].trim().toLowerCase();

/** application/json and every structured-syntax-suffix `+json` type (RFC
 *  6839: vnd.api+json, ld+json, hal+json, problem+json) — what the JSON
 *  parser reads. The gate below lets the same set through: it used to admit
 *  `+json` while `express.json()` (default type: application/json only) skipped
 *  it, so the route saw an empty body — a 400 on test_sql / chat, a 500 on
 *  /system/aimodel (FUZZ-03b). */
export const isJsonMime = (mime: string): boolean =>
  mime === 'application/json' || mime.endsWith('+json');

const isParsedType = (contentType: string): boolean => {
  const mime = mimeOf(contentType);
  return (
    isJsonMime(mime) ||
    mime === 'application/x-www-form-urlencoded' ||
    mime.startsWith('multipart/')
  );
};
const refuseUnparsedBody = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  const type = req.headers['content-type'];
  const hasBody =
    Number(req.headers['content-length']) > 0 ||
    req.headers['transfer-encoding'] != null;
  if (hasBody && type && !isParsedType(type)) {
    next(
      new HttpException(
        tr('common.unsupported_media_type', undefined, langOf(req)),
        415,
      ),
    );
    return;
  }
  next();
};

/** Install the parsers on an app created with `{ bodyParser: false }`. Same
 *  order and options as Nest's registerParserMiddleware (json, then
 *  urlencoded with `extended: true`), behind the unparsed-type guard. */
export function useBodyParsers(app: INestApplication): void {
  app.use(refuseUnparsedBody);
  app.use(
    mapped(
      express.json({
        type: (req: IncomingMessage) =>
          isJsonMime(mimeOf(String(req.headers['content-type'] ?? ''))),
      }),
    ),
  );
  app.use(mapped(express.urlencoded({ extended: true })));
}
