/** Prompt-side text builders of the chat pipeline that are pure functions
 *  of their input — lifted verbatim out of chat.service.ts (eslint
 *  max-lines): the clarify texts a user turn is rebuilt from, the
 *  `{candidate_tables}` block of the generate_sql prompt, and the user
 *  turn of a clarified record's history. */
import type { Prisma } from '@prisma/client';
import type { TableRecallCandidate } from '../datasource/table-recall';

/** Accumulated supplement texts from a stored clarify answer. Rows written by
 *  the multi-round flow carry `texts` (one entry per answered round); legacy
 *  rows only have the single `text`. */
export function clarifyAnswerTexts(answer: Prisma.JsonValue | null): string[] {
  if (answer == null || typeof answer !== 'object' || Array.isArray(answer)) {
    return [];
  }
  const raw = (answer as { texts?: unknown }).texts;
  const texts = Array.isArray(raw)
    ? raw
        .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
        .map((t) => t.trim())
    : [];
  if (texts.length > 0) return texts;
  const text = (answer as { text?: unknown }).text;
  return typeof text === 'string' && text.trim() ? [text.trim()] : [];
}

/** Confirmed filter values of a stored clarify answer — `table.column=value`,
 *  one per picked option of every values round (item 18). */
export function clarifyAnswerValues(answer: Prisma.JsonValue | null): string[] {
  if (answer == null || typeof answer !== 'object' || Array.isArray(answer)) {
    return [];
  }
  const raw = (answer as { values?: unknown }).values;
  return Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
}

/** Table picks of a stored clarify answer — table id → table name. The two
 *  lists are written together (buildClarifyAnswer); a row without names maps
 *  an id to its own text, a malformed entry is dropped. */
export function clarifyAnswerTablePicks(
  answer: Prisma.JsonValue | null,
): Map<number, string> {
  const out = new Map<number, string>();
  if (answer == null || typeof answer !== 'object' || Array.isArray(answer)) {
    return out;
  }
  const ids = (answer as { table_ids?: unknown }).table_ids;
  if (!Array.isArray(ids)) return out;
  const names = (answer as { table_names?: unknown }).table_names;
  ids.forEach((id, i) => {
    if (typeof id !== 'number' || !Number.isInteger(id)) return;
    const name: unknown = Array.isArray(names) ? names[i] : undefined;
    out.set(id, typeof name === 'string' && name !== '' ? name : String(id));
  });
  return out;
}

/** A clarify candidate plus the actor-effective table semantic, when one
 *  exists. `comment` is kept for the deterministic gate's explicit-mention
 *  detection (needsClarify); the UI prefers `meaning` for display. */
export type ClarifyOption = TableRecallCandidate & { meaning?: string };

/** Render the `{candidate_tables}` prompt block: recalled tables omitted
 *  from the stuffed schema, one `- name: meaning|comment` line each. */
export function renderCandidateTables(
  options: ClarifyOption[],
  stuffedIds: Set<number>,
): string {
  return options
    .filter((o) => !stuffedIds.has(o.id))
    .map((o) => {
      const desc = (o.meaning ?? '').trim() || (o.comment ?? '').trim();
      return desc ? `- ${o.tableName}: ${desc}` : `- ${o.tableName}`;
    })
    .join('\n');
}

/** The user turn = the original question + the clarify round's answer
 *  (picked table names / supplement text), so later turns inherit the
 *  clarification instead of re-asking. The label is prompt-side content —
 *  zh-CN only is acceptable (the LLM reads both, the user never sees it). */
export function userRoundContent(r: {
  question: string;
  clarifyAnswer: Prisma.JsonValue | null;
}): string {
  const a = r.clarifyAnswer;
  if (a == null || typeof a !== 'object' || Array.isArray(a)) {
    return r.question;
  }
  const extras: string[] = [];
  const tableNames = (a as { table_names?: unknown }).table_names;
  if (
    Array.isArray(tableNames) &&
    tableNames.some((n) => typeof n === 'string')
  ) {
    extras.push(
      `涉及表：${tableNames.filter((n): n is string => typeof n === 'string').join('、')}`,
    );
  }
  // Values pauses: the filter conditions the user confirmed (item 18).
  const values = clarifyAnswerValues(a);
  if (values.length > 0) {
    extras.push(`已确认筛选条件：${values.join('、')}`);
  }
  // Every round's supplement (legacy rows: the single `text`), so later
  // turns inherit the full clarification instead of only the last round.
  extras.push(...clarifyAnswerTexts(a));
  return extras.length ? `${r.question}（${extras.join('；')}）` : r.question;
}
