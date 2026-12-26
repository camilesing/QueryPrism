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

/** Install the parsers on an app created with `{ bodyParser: false }`. Same
 *  order and options as Nest's registerParserMiddleware (json, then
 *  urlencoded with `extended: true`). */
export function useBodyParsers(app: INestApplication): void {
  app.use(mapped(express.json()));
  app.use(mapped(express.urlencoded({ extended: true })));
}
