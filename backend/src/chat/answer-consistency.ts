/** Answer consistency — checks an LLM answer (analysis / predict prose)
 *  against the query result rows it was written from. Pure functions, no I/O.
 *
 *  Replaces `analysis-number-check.ts` (the first checker, which compared
 *  every integer/decimal token against the row cells). This module:
 *  - extracts ONE headline number from the text: the largest absolute value
 *    after Chinese (万/亿/千/百, compounds 十万/百万/千万/万亿) and ASCII
 *    (K/M/B) unit conversion and thousands-separator folding, with dates,
 *    years and clock times excluded;
 *  - compares it against the comparable pool — every numeric cell plus, when
 *    the result was NOT truncated, every numeric column's sum — within 0.1%
 *    relative tolerance (a percentage headline also tries value / 100);
 *  - separately detects "refused although there is data": a polite refusal
 *    sentence (zh/en) in a record whose result has rows.
 *
 *  Advisory only — a flag never alters the persisted answer text.
 *  Known limitations: one headline per answer (a wrong secondary figure is
 *  not checked); a column sum is only meaningful for additive columns (a sum
 *  over a ratio column still enters the pool, so a headline equal to it
 *  passes); a refusal is only detected when the text carries NO non-year
 *  number (a refusal that also cites a figure is treated as analysis);
 *  dates are recognised syntactically, an epoch integer stays a number. */

export type ConsistencyKind = 'analysis' | 'predict';

export interface ExtractedNumber {
  /** The token as it appeared in the text, e.g. `1.5万` / `2,345`. */
  raw: string;
  /** Absolute value after unit conversion; sign dropped (the headline rule
   *  compares magnitudes). */
  value: number;
  /** Followed by `%` / `％` — the pool is also compared against value / 100. */
  percent: boolean;
  /** Character offset of the token in the source text. */
  index: number;
}

export interface ConsistencyReport {
  version: 1;
  kind: ConsistencyKind;
  /** null: the text carries no usable number — nothing to check. */
  headline: { raw: string; value: number; percent: boolean } | null;
  /** The comparable pool that was actually used. */
  pool: { cells: number; column_sums: number; truncated: boolean };
  /** How the headline was found in the pool; null = no match (or no
   *  headline). `column_sum` = a per-column sum, `cell` = a single cell. */
  matched: { by: 'cell' | 'column_sum'; value: number } | null;
  refusal_with_data: boolean;
  /** headline found but matched nothing, OR refusal_with_data. */
  flagged: boolean;
  reasons: Array<'headline_mismatch' | 'refused_with_data'>;
  /** Set by the caller when a rewrite-once round produced the final text. */
  rewritten?: boolean;
}

export const CONSISTENCY_TOLERANCE_PCT = 0.1;

const UNIT_MULTIPLIERS: Record<string, number> = {
  万亿: 1e12,
  亿: 1e8,
  十万: 1e5,
  百万: 1e6,
  千万: 1e7,
  万: 1e4,
  千: 1e3,
  百: 1e2,
  K: 1e3,
  k: 1e3,
  M: 1e6,
  B: 1e9,
};

/** Date / year / clock-time spans, blanked before number extraction. Each
 *  pattern is applied globally; a hit is replaced by spaces of the same
 *  length so offsets stay aligned with the source text. */
const EXCLUDED_SPANS: RegExp[] = [
  // 2024-01-15 / 2024/1/5 / 2024.01.15
  /\d{4}\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{1,2}/g,
  // 01/15/2024 / 15-01-2024
  /\d{1,2}\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{4}/g,
  // 2024年 / 2024年1月 / 2024年1月15日 / 1月15日
  /\d{4}\s*年(?:\s*\d{1,2}\s*月)?(?:\s*\d{1,2}\s*日)?/g,
  /\d{1,2}\s*月\s*\d{1,2}\s*日/g,
  // 12:30 / 12:30:45
  /\d{1,2}:\d{2}(?::\d{2})?/g,
  // a bare 4-digit year 1900–2099: not part of a decimal, not followed by a
  // unit or percent sign (so `2024万` keeps its unit)
  /(?<![\d.])(?:19|20)\d{2}(?![\d.万亿千百KkMmB%％])/g,
];

/** A number token: thousands-separated or plain decimal, an optional unit
 *  word, an optional percent sign. An ASCII unit must not run into another
 *  letter (`1.5MB` is not a unit). */
const NUMBER_TOKEN =
  /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(\s*)(万亿|十万|百万|千万|亿|万|千|百|[KkMmB](?![A-Za-z0-9_]))?(\s*)([%％])?/g;

/** Text with every excluded span blanked (same length). */
function blankExcluded(text: string): string {
  let out = text;
  for (const re of EXCLUDED_SPANS) {
    re.lastIndex = 0;
    out = out.replace(re, (m) => ' '.repeat(m.length));
  }
  return out;
}

/** Every number in the text, in order of appearance. */
export function extractNumbers(text: string): ExtractedNumber[] {
  const blanked = blankExcluded(text ?? '');
  const found: ExtractedNumber[] = [];
  NUMBER_TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUMBER_TOKEN.exec(blanked)) !== null) {
    const digits = m[1].replace(/,/g, '');
    const value = Number(digits) * (m[3] ? UNIT_MULTIPLIERS[m[3]] : 1);
    if (!Number.isFinite(value)) continue;
    const raw = text.slice(m.index, m.index + m[0].length).trim();
    found.push({
      raw,
      value: Math.abs(value),
      percent: !!m[5],
      index: m.index,
    });
  }
  return found;
}

/** The headline: the extracted number with the largest absolute value (the
 *  first one on ties). Zero never qualifies — "0 条记录" is a count, not a
 * figure to verify. */
export function pickHeadline(
  numbers: ExtractedNumber[],
): ExtractedNumber | undefined {
  let best: ExtractedNumber | undefined;
  for (const n of numbers) {
    if (n.value === 0) continue;
    if (!best || n.value > best.value) best = n;
  }
  return best;
}

/** A cell as a comparable number: a finite number, or a numeric string
 *  (optionally thousands-separated, optionally signed; leading zeros are
 *  kept, so `'0012'` parses as 12). Anything else is `null` — booleans,
 *  objects, blanks, dates. */
export function numericCell(cell: unknown): number | null {
  if (typeof cell === 'number') return Number.isFinite(cell) ? cell : null;
  if (typeof cell === 'string') {
    const s = cell.trim();
    if (!/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$|^[+-]?\d+(\.\d+)?$/.test(s)) {
      return null;
    }
    const v = Number(s.replace(/,/g, ''));
    return Number.isFinite(v) ? v : null;
  }
  if (typeof cell === 'bigint') return Number(cell);
  return null;
}

export interface ComparablePool {
  /** Every numeric cell value. */
  cells: number[];
  /** Per-column sums — only when the result is NOT truncated, and only for
   *  columns whose every non-empty cell is numeric. */
  sums: number[];
  truncated: boolean;
}

export function collectComparables(
  rows: readonly unknown[][] | null | undefined,
  truncated: boolean,
): ComparablePool {
  const cells: number[] = [];
  const sums: number[] = [];
  if (!rows || rows.length === 0) {
    return { cells, sums, truncated };
  }
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const cell of row) {
      const v = numericCell(cell);
      if (v !== null) cells.push(v);
    }
  }
  if (truncated) return { cells, sums, truncated };
  const width = Math.max(...rows.map((r) => (Array.isArray(r) ? r.length : 0)));
  for (let c = 0; c < width; c++) {
    let sum = 0;
    let count = 0;
    let numeric = true;
    for (const row of rows) {
      if (!Array.isArray(row) || !(c in row)) continue;
      const cell = row[c];
      if (cell === null || cell === undefined || cell === '') continue;
      const v = numericCell(cell);
      if (v === null) {
        numeric = false;
        break;
      }
      sum += v;
      count++;
    }
    if (numeric && count > 0 && Number.isFinite(sum)) sums.push(sum);
  }
  return { cells, sums, truncated };
}

/** `|a - b| <= pct% of the larger magnitude`; 0 equals 0. */
export function withinTolerance(
  a: number,
  b: number,
  pct: number = CONSISTENCY_TOLERANCE_PCT,
): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  if (scale === 0) return true;
  return Math.abs(a - b) <= (pct / 100) * scale;
}

/** The headline matches a pool value directly, or (percent only) as
 *  value / 100 — "占比 35%" against a 0.35 ratio column. */
function headlineMatches(
  headline: ExtractedNumber,
  candidate: number,
): boolean {
  if (withinTolerance(headline.value, candidate)) return true;
  return headline.percent && withinTolerance(headline.value / 100, candidate);
}

// Polite refusal sentences. zh: an apology tied to an inability, or a
// "nothing found" clause; en: sorry/unfortunately + inability, or a plain
// "no data / nothing found". Matched on the lower-cased text.
const REFUSAL_PATTERNS: RegExp[] = [
  /(很抱歉|抱歉|对不起|遗憾)[^。！？!?\n]{0,40}(无法|不能|没法|没有|未|查不到|找不到|提供不了|不支持|难以)/,
  /(没有|暂无|未|无)(找到|查询到|检索到|查到|发现|相关|可用|匹配)[^。！？!?\n]{0,20}(数据|记录|结果|信息|内容)?/,
  /(无法|不能|没法|难以)(提供|回答|查询|获取|生成|给出)[^。！？!?\n]{0,20}(数据|答案|结果|信息|分析|预测)/,
  /暂无(相关|可用|匹配的?)?(数据|记录|结果|信息)/,
  /查不到|未查询到|无相关数据/,
  /\b(sorry|apolog[iy]z\w*|unfortunately)\b[^.\n]{0,60}\b(unable|cannot|can't|could not|couldn't|no|not|don't|do not|won't)\b/,
  /\b(no|without|does not have|doesn't have|has no)\s+(any\s+)?(data|records?|results?|information|rows?|matching)\b/,
  /\b(unable|cannot|can't|could not|couldn't)\s+to\s+(provide|answer|find|retrieve|generate|query)\b/,
  /\b(nothing|no\s+\w+)\s+(found|matches|matching)\b/,
];

/** "Refused although there is data": the text is a polite refusal and
 *  carries no non-year number (a text that cites figures is analysis, not a
 *  refusal — keeps a caveat such as "没有数据的月份" from flagging). */
export function detectRefusalWithData(text: string, hasData: boolean): boolean {
  if (!hasData || !text) return false;
  const trimmed = text.trim();
  if (trimmed.length > 400) return false;
  if (pickHeadline(extractNumbers(trimmed))) return false;
  const lower = trimmed.toLowerCase();
  return REFUSAL_PATTERNS.some((re) => re.test(lower));
}

export interface ConsistencyOptions {
  /** The persisted `truncated` flag of the query result — a capped result
   *  has no trustworthy column sums. */
  truncated?: boolean;
  kind?: ConsistencyKind;
}

export function checkAnswerConsistency(
  text: string,
  rows: readonly unknown[][] | null | undefined,
  opts: ConsistencyOptions = {},
): ConsistencyReport {
  const truncated = opts.truncated === true;
  const kind: ConsistencyKind = opts.kind ?? 'analysis';
  const headline = pickHeadline(extractNumbers(text ?? '')) ?? null;
  const pool = collectComparables(rows, truncated);
  const reasons: ConsistencyReport['reasons'] = [];
  let matched: ConsistencyReport['matched'] = null;
  if (headline) {
    const cell = pool.cells.find((c) => headlineMatches(headline, c));
    if (cell !== undefined) {
      matched = { by: 'cell', value: cell };
    } else {
      const sum = pool.sums.find((c) => headlineMatches(headline, c));
      if (sum !== undefined) matched = { by: 'column_sum', value: sum };
    }
    if (!matched) reasons.push('headline_mismatch');
  }
  const refusal = detectRefusalWithData(
    text ?? '',
    Array.isArray(rows) && rows.length > 0,
  );
  if (refusal) reasons.push('refused_with_data');
  return {
    version: 1,
    kind,
    headline: headline
      ? { raw: headline.raw, value: headline.value, percent: headline.percent }
      : null,
    pool: {
      cells: pool.cells.length,
      column_sums: pool.sums.length,
      truncated,
    },
    matched,
    refusal_with_data: refusal,
    flagged: reasons.length > 0,
    reasons,
  };
}

/** Server-side rewrite feedback for `analysis.rewrite_once` — tells the model
 *  exactly which figure the result does not carry (or that it refused
 *  although rows exist). Rendered into the generate_analysis template's
 *  `{consistency_feedback}` placeholder (a blank line when there is no
 *  feedback — the template has no conditional blocks). */
export function renderConsistencyFeedback(report: ConsistencyReport): string {
  const lines: string[] = [];
  if (report.reasons.includes('headline_mismatch') && report.headline) {
    lines.push(
      `Your previous answer stated "${report.headline.raw}" (${report.headline.value}), ` +
        'but no cell and no column sum in the query result equals it within 0.1%. ' +
        'That figure is NOT in the result. Rewrite the answer using ONLY figures ' +
        'that appear in the query result (cells, or column totals you compute from it).',
    );
  }
  if (report.reasons.includes('refused_with_data')) {
    lines.push(
      'Your previous answer declined to answer, but the query result DOES contain rows. ' +
        'Rewrite the answer and analyse the rows that are present.',
    );
  }
  if (lines.length === 0) return '';
  return `\n## Consistency Feedback (rewrite round)\n${lines.join('\n')}\n`;
}
