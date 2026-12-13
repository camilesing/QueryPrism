/** Clarify pauses of the chat pipeline — the shared commit (increment the
 *  round counter + persist the pending payload in ONE transaction) and the
 *  `values` pause built on it. The values pause is reached when the
 *  filter-value-domain gate (filter-domain-gate.ts) rejects a round: the user
 *  is asked to pick the intended value from the closest candidates at once —
 *  no retry round whose feedback ("or drop the filter") may widen the result.
 *  Lives outside chat.service.ts (eslint max-lines). Pure helpers first;
 *  `commitClarifyPause` is the only function that touches the database.
 *
 *  Contract: the pause payload carries `kind: 'values'` and `options` with
 *  stable ids (an id encodes table.column + value, so the same pause yields
 *  the same ids); the resume names picked ids, and the server expands ONLY
 *  ids this pause offered into confirmed filter conditions — the client can
 *  never inject a predicate the gate did not propose. Old clients that send
 *  no `kind` keep the table flow untouched. */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service';
import { clarifyAnswerValues, type ClarifyOption } from './prompt-rounds';
import type { DomainViolation } from './sql-filter-domain-verify';

export type ClarifyKind = 'tables' | 'values';

/** One offered value of a `values` pause. */
export interface ClarifyValueOption {
  /** Stable: base64url of JSON [table, column, value]. */
  id: string;
  table: string;
  column: string;
  value: string;
}

export interface ClarifyValuesPayload {
  kind: 'values';
  question: string;
  options: ClarifyValueOption[];
  /** Every offered option may be picked. */
  max_select: number;
}

/** Upper bound on offered options per pause (closest candidates of every
 *  violation, in offer order). */
export const VALUE_OPTIONS_CAP = 8;

function toB64Url(s: string): string {
  return Buffer.from(s, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fromB64Url(s: string): string {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(
    s.replace(/-/g, '+').replace(/_/g, '/') + pad,
    'base64',
  ).toString('utf8');
}

export function encodeOptionId(
  table: string,
  column: string,
  value: string,
): string {
  return toB64Url(JSON.stringify([table, column, value]));
}

/** Inverse of `encodeOptionId`; null on anything that is not a well-formed
 *  id (the resume treats such input as "nothing picked"). */
export function decodeOptionId(id: string): ClarifyValueOption | null {
  try {
    const raw: unknown = JSON.parse(fromB64Url(id));
    if (
      Array.isArray(raw) &&
      raw.length === 3 &&
      raw.every((p) => typeof p === 'string')
    ) {
      return { id, table: raw[0], column: raw[1], value: raw[2] };
    }
  } catch {
    /* not a base64url JSON tuple */
  }
  return null;
}

/** The options of a values pause: every violation's closest candidates,
 *  de-duplicated by id, capped. A violation without candidates offers
 *  nothing (the user can still answer with free text). */
export function buildValueOptions(
  violations: readonly DomainViolation[],
  cap: number = VALUE_OPTIONS_CAP,
): ClarifyValueOption[] {
  const out: ClarifyValueOption[] = [];
  const seen = new Set<string>();
  for (const v of violations) {
    for (const value of v.candidates) {
      const id = encodeOptionId(v.table, v.column, value);
      if (seen.has(id) || out.length >= cap) continue;
      seen.add(id);
      out.push({ id, table: v.table, column: v.column, value });
    }
  }
  return out;
}

export function valueClarifyPayload(
  question: string,
  violations: readonly DomainViolation[],
): ClarifyValuesPayload {
  const options = buildValueOptions(violations);
  return { kind: 'values', question, options, max_select: options.length };
}

/** A confirmed filter as the server re-derives it from the picked ids. */
export interface ConfirmedFilter {
  table: string;
  column: string;
  value: string;
}

/** The options a persisted clarify payload offered (undefined for a table
 *  pause or a malformed payload). Shape-checked field by field. */
export function readValueOptions(
  raw: unknown,
): ClarifyValueOption[] | undefined {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
    return undefined;
  const p = raw as { kind?: unknown; options?: unknown };
  if (p.kind !== 'values' || !Array.isArray(p.options)) return undefined;
  return p.options.filter(
    (o): o is ClarifyValueOption =>
      o != null &&
      typeof o === 'object' &&
      typeof (o as ClarifyValueOption).id === 'string' &&
      typeof (o as ClarifyValueOption).table === 'string' &&
      typeof (o as ClarifyValueOption).column === 'string' &&
      typeof (o as ClarifyValueOption).value === 'string',
  );
}

/** Expand picked ids into confirmed filters, honouring ONLY ids the pause
 *  offered (an unknown id is dropped, never trusted); order of the pick is
 *  kept, duplicates collapse. */
export function expandConfirmedFilters(
  ids: readonly string[] | undefined,
  offered: readonly ClarifyValueOption[] | undefined,
): ConfirmedFilter[] {
  const byId = new Map((offered ?? []).map((o) => [o.id, o]));
  const out: ConfirmedFilter[] = [];
  for (const id of ids ?? []) {
    const o = byId.get(id);
    if (
      !o ||
      out.some(
        (f) =>
          f.table === o.table && f.column === o.column && f.value === o.value,
      )
    ) {
      continue;
    }
    out.push({ table: o.table, column: o.column, value: o.value });
  }
  return out;
}

/** Prompt-side rendering of the confirmed conditions — one SQL-style
 *  predicate each (single quotes doubled). Empty when nothing was confirmed. */
export function renderConfirmedFilters(
  filters: readonly ConfirmedFilter[],
): string {
  return filters
    .map((f) => `${f.table}.${f.column} = '${f.value.replace(/'/g, "''")}'`)
    .join(' AND ');
}

/** `{confirmed_filters}` block of the generate_sql template; '' when there
 *  is nothing to inject (the template has no conditional blocks). */
export function confirmedFiltersBlock(
  filters: readonly ConfirmedFilter[],
): string {
  if (filters.length === 0) return '';
  return (
    '\n## Confirmed Filter Conditions (the user picked these values — use them EXACTLY as written)\n' +
    `${renderConfirmedFilters(filters)}\n`
  );
}

/** History-side label of the user turn (zh-CN prompt-side content, like the
 *  「涉及表」 label): the picked conditions in pick order. */
export function confirmedFiltersLabel(
  filters: readonly ConfirmedFilter[],
): string {
  return filters.map((f) => `${f.table}.${f.column} = ${f.value}`).join('、');
}

/** The table pause payload (the classic clarify card): the candidate tables
 *  with their effective meaning, the cap, the LLM's one-liner when the pause
 *  came from the need_clarify contract, and the advisory preselection (the
 *  resume endpoint still enforces the cap). `round` is added by the commit. */
export function tableClarifyPayload(
  question: string,
  pool: readonly ClarifyOption[],
  maxSelect: number,
  reason?: string,
  suggestedTableIds?: number[],
) {
  return {
    question,
    candidates: pool.map((c) => ({
      table_id: c.id,
      table_name: c.tableName,
      comment: c.comment,
      ...(c.meaning ? { meaning: c.meaning } : {}),
    })),
    max_select: maxSelect,
    ...(reason ? { reason } : {}),
    ...(suggestedTableIds && suggestedTableIds.length > 0
      ? { suggested_table_ids: suggestedTableIds }
      : {}),
  };
}

/** The persisted `clarifyAnswer` of a resume: this round's table picks and
 *  supplement, every round's accumulated texts and confirmed filter values,
 *  the skip flag. Keys with nothing set are omitted. */
export function buildClarifyAnswer(o: {
  tableIds: number[];
  tableName: (id: number) => string | number;
  text: string;
  accumulatedTexts: string[];
  values: string[];
  skip: boolean;
}) {
  return {
    table_ids: o.tableIds.length > 0 ? o.tableIds : undefined,
    table_names:
      o.tableIds.length > 0 ? o.tableIds.map(o.tableName) : undefined,
    text: o.text || undefined,
    ...(o.accumulatedTexts.length > 0 ? { texts: o.accumulatedTexts } : {}),
    ...(o.values.length > 0 ? { values: o.values } : {}),
    skip: o.skip || undefined,
  };
}

/** Commit a clarify pause: increment `clarifyRound` and persist the payload
 *  (carrying the post-increment value as its `round` token) together with
 *  `clarifyStatus: 'pending'` in ONE transaction, so the token the resume
 *  claim checks is the committed one even if the stream dies right after.
 *  Shared by the table pause and the values pause. */
export async function commitClarifyPause<T extends object>(
  prisma: PrismaService,
  recordId: number,
  basePayload: T,
): Promise<T & { round: number }> {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.chatRecord.update({
      where: { id: recordId },
      data: { clarifyRound: { increment: 1 } },
      select: { clarifyRound: true },
    });
    const next = { ...basePayload, round: updated.clarifyRound };
    await tx.chatRecord.update({
      where: { id: recordId },
      data: {
        clarify: next,
        clarifyStatus: 'pending',
      },
    });
    return next;
  });
}

/** The `values` a resume persists: every earlier round's confirmed filters
 *  plus this round's picks — later turns inherit them all (prompt-rounds.ts
 *  renders the label). */
export function mergeConfirmedValues(
  priorAnswer: Prisma.JsonValue | null,
  confirmed: readonly ConfirmedFilter[],
): string[] {
  return [
    ...clarifyAnswerValues(priorAnswer),
    ...confirmed.map((f) => `${f.table}.${f.column}=${f.value}`),
  ];
}
