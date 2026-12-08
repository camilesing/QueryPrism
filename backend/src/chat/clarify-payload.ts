// clarify-payload — defensive readers of the clarify JSON stored on a
// ChatRecord. A hand-corrupted or legacy payload degrades to "no candidates /
// no cap" (the resume path then rejects table picks) instead of throwing
// mid-stream.
import type { Prisma } from '@prisma/client';

export type ClarifyCandidate = { table_id: number; table_name: string };

/** Candidates from a stored clarify payload. */
export function clarifyCandidates(
  clarify: Prisma.JsonValue | null,
): ClarifyCandidate[] {
  if (
    clarify == null ||
    typeof clarify !== 'object' ||
    Array.isArray(clarify)
  ) {
    return [];
  }
  const raw = (clarify as { candidates?: unknown }).candidates;
  if (!Array.isArray(raw)) return [];
  const out: ClarifyCandidate[] = [];
  for (const c of raw) {
    if (c == null || typeof c !== 'object' || Array.isArray(c)) continue;
    const { table_id, table_name } = c as {
      table_id?: unknown;
      table_name?: unknown;
    };
    if (typeof table_id === 'number' && typeof table_name === 'string') {
      out.push({ table_id, table_name });
    }
  }
  return out;
}

export function clarifyCandidateIds(
  clarify: Prisma.JsonValue | null,
): number[] {
  return clarifyCandidates(clarify).map((c) => c.table_id);
}

/** table_id → table_name of a stored clarify payload. */
export function clarifyCandidateNames(
  clarify: Prisma.JsonValue | null,
): Map<number, string> {
  return new Map(
    clarifyCandidates(clarify).map((c) => [c.table_id, c.table_name]),
  );
}

/** The advisory `max_select` stored on the pending payload; null when the
 *  payload is corrupt/legacy. The frontend renders radio-style limits, but
 *  the resume endpoint enforces the same cap server-side. */
export function clarifyMaxSelect(
  clarify: Prisma.JsonValue | null,
): number | null {
  if (
    clarify == null ||
    typeof clarify !== 'object' ||
    Array.isArray(clarify)
  ) {
    return null;
  }
  const raw = (clarify as { max_select?: unknown }).max_select;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : null;
}
