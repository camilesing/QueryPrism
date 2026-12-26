// domain-list — the rule behind an assistant's `domain` column (EMBAPP-06):
// a comma / semicolon separated list of parent-page origins, the same split
// and shape the admin form checks (`Page.vue` splitString + Expression), but
// anchored: an origin is `http(s)://host[:port]` and nothing else — no path,
// no trailing slash, no scheme other than http(s) (`javascript:` is refused).
// A browser origin never carries a path, so an entry with one could never
// match a real Origin header; refusing it here fails loud instead.
import { BadRequestException } from '@nestjs/common';
import { tr } from '../common/i18n/translate';

const ORIGIN_RE = /^https?:\/\/[^\s/?#]+$/i;

export function splitDomainList(domain: string): string[] {
  return domain
    .split(/[,;]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

/** The first entry the rule refuses, or null when the whole list is valid.
 *  An empty / separator-only string is refused as '' (null is the way to
 *  clear the column). */
export function invalidDomainEntry(domain: string): string | null {
  const entries = splitDomainList(domain);
  if (entries.length === 0) return '';
  for (const entry of entries) {
    if (!ORIGIN_RE.test(entry)) return entry;
  }
  return null;
}

/** 400 `assistant.domain_invalid` naming the offending entry. */
export function assertDomainList(domain: string | null | undefined): void {
  if (domain == null) return; // null clears, undefined = not sent
  const bad = invalidDomainEntry(domain);
  if (bad !== null) {
    throw new BadRequestException(
      tr('assistant.domain_invalid', { entry: bad }),
    );
  }
}
