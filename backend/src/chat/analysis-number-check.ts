// analysis-number-check — deterministic guard against hallucinated numbers
// in LLM analysis prose. The analysis generator sees the query result as
// TEXT and can invent figures ("总计 12,845 元") that no result cell
// supports. This module extracts the numbers an analysis cites and checks
// each against the numeric cells of the stored QueryResult rows (unknown[][]
// — column order matches `columns`). A cited number that matches no cell
// within a small tolerance is reported; the caller surfaces a non-blocking
// warning (the flag NEVER rewrites or blocks the analysis itself).
//
// Skipped tokens (deliberate false-positive avoidance):
//   - `%`-suffixed numbers (ratio phrasing: result tables rarely carry a
//     percentage column; e.g. "占比 35%" is computed, not quoted),
//   - plain 4-digit 1900-2100 integers (years / dates),
//   - single digits 0-9 (counts like "3 家门店" and ordinals are too common
//     to be distinguishable from real data references).
//
// Known limitations: numbers inside quoted table/field names are extracted
// too; a cited SUM of rows is flagged even when each underlying row is real
// (the model computing totals itself is exactly the failure mode this
// guards, but an analysis legitimately restating a total present only as
// scattered rows will be flagged); values with exotic thousand separators
// (1.234,56) are not normalized; tolerance is 0.5% relative, so a cited
// rounded value (1234.6 for 1234.56) passes while a different magnitude
// does not.
export interface NumberWarning {
  /** The raw token exactly as it appeared in the analysis text. */
  value: string;
}

const NUMBER_RE =
  /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+\.\d+|-?\d+%?|\d+%|\d+\.\d+%/g;

/** Relative tolerance for "the same number" (0.5%, min 0.05 absolute so
 *  small values like 0.01 vs 0.011 do not flip). */
function closeEnough(a: number, b: number): boolean {
  const diff = Math.abs(a - b);
  const scale = Math.max(Math.abs(a), Math.abs(b), 1);
  return diff <= 0.005 * scale || diff <= 0.05;
}

/** Numbers present in the result grid. number cells directly; string cells
 *  only when they parse as finite numbers; everything else ignored. */
function collectRowNumbers(
  rows: readonly unknown[][] | undefined,
): Set<number> {
  const values = new Set<number>();
  if (!rows) return values;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const cell of row) {
      if (typeof cell === 'number' && Number.isFinite(cell)) {
        values.add(cell);
      } else if (
        typeof cell === 'string' &&
        cell.trim() !== '' &&
        Number.isFinite(Number(cell))
      ) {
        values.add(Number(cell));
      }
    }
  }
  return values;
}

/** True when the token is exempt from checking (see module header). */
function isExempt(token: string, n: number): boolean {
  if (token.endsWith('%')) return true;
  if (!token.includes('.') && n >= 1900 && n <= 2100) return true; // year
  if (Number.isInteger(n) && Math.abs(n) < 10) return true; // single digit
  return false;
}

/**
 * Numbers cited by `analysis` that no result cell supports, in order of
 * appearance, deduplicated, capped at 5. Empty when the rows are missing,
 * empty, or every checked number matches.
 */
export function flagContradictoryNumbers(
  analysis: string,
  rows: readonly unknown[][] | undefined,
): NumberWarning[] {
  const known = collectRowNumbers(rows);
  if (known.size === 0) return [];
  const seen = new Set<string>();
  const flagged: NumberWarning[] = [];
  for (const token of analysis.match(NUMBER_RE) ?? []) {
    if (seen.has(token) || flagged.some((w) => w.value === token)) continue;
    const n = Number(token.replace(/,/g, '').replace(/%$/, ''));
    if (!Number.isFinite(n) || isExempt(token, n)) continue;
    let matched = false;
    for (const v of known) {
      if (closeEnough(n, v)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      flagged.push({ value: token });
      if (flagged.length >= 5) break;
    }
  }
  return flagged;
}
