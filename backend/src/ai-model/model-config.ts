// model-config — validation of an AI model's advanced parameters (the
// Json `config` column; MODEL-06). The admin form sends `config_list`, an
// array of `{key, name?, val}` rows (val arrives as a string); programmatic
// clients may send a plain object `key → value`. Both shapes are stored as
// given — only the values are checked, so a read-back is byte-identical.
//
// Known keys are range-checked: temperature 0..2, top_p 0..1, the penalties
// -2..2, max_tokens / max_completion_tokens / n a positive integer;
// extra_body must be a JSON object. Any other key passes through untouched
// (the provider SDKs own the rest). Known limitation: the chat pipeline does
// not apply these parameters to the LLM call yet — the column is read by the
// admin page only.
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { tr } from '../common/i18n/translate';

/** key → [min, max, integer] */
const RANGES: Record<string, [number, number, boolean]> = {
  temperature: [0, 2, false],
  top_p: [0, 1, false],
  presence_penalty: [-2, 2, false],
  frequency_penalty: [-2, 2, false],
  max_tokens: [1, Number.MAX_SAFE_INTEGER, true],
  max_completion_tokens: [1, Number.MAX_SAFE_INTEGER, true],
  n: [1, Number.MAX_SAFE_INTEGER, true],
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function checkValue(key: string, val: unknown): void {
  const range = RANGES[key];
  if (range) {
    const n = typeof val === 'number' ? val : Number(String(val).trim());
    const [min, max, integer] = range;
    if (
      val === '' ||
      !Number.isFinite(n) ||
      n < min ||
      n > max ||
      (integer && !Number.isInteger(n))
    ) {
      throw new BadRequestException(
        tr('ai-model.config_range_invalid', {
          key,
          min,
          max: Number.isFinite(max) ? max : '',
          int: integer ? tr('ai-model.config_rule_integer') : '',
        }),
      );
    }
    return;
  }
  if (key === 'extra_body') {
    const parsed = typeof val === 'string' ? safeParse(val) : val;
    if (!isRecord(parsed)) {
      throw new BadRequestException(
        tr('ai-model.config_json_invalid', { key }),
      );
    }
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** `api_domain` (MODEL-08): blank clears it; anything else must be an http(s)
 *  URL — `ftp://`, `file://` and bare hostnames used to be stored and then
 *  hung the connectivity probe for the OS connect timeout. 400 otherwise.
 *  Known limitation: the host is not resolved here — a loopback / private
 *  address is an admin's choice (the probe answer never echoes its body, see
 *  LlmService.testConnection). */
export function validApiDomain(raw: string): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException(tr('ai-model.api_domain_invalid'));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException(tr('ai-model.api_domain_invalid'));
  }
  return value;
}

/** Validate `config`; returns it unchanged for storage. 400 on a bad shape
 *  or an out-of-range / malformed value. */
export function normalizeModelConfig(raw: unknown): Prisma.InputJsonValue {
  if (Array.isArray(raw)) {
    for (const row of raw) {
      if (!isRecord(row) || typeof row.key !== 'string' || !row.key.trim()) {
        throw new BadRequestException(tr('ai-model.config_shape_invalid'));
      }
      if ('val' in row) checkValue(row.key, row.val);
    }
    return raw as Prisma.InputJsonValue;
  }
  if (isRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) checkValue(key, val);
    return raw as Prisma.InputJsonValue;
  }
  throw new BadRequestException(tr('ai-model.config_shape_invalid'));
}
