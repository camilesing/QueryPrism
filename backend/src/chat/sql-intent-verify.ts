// sql-intent-verify — deterministic cross-check between the SQL the model wrote
// and the intent it declared in the generate_sql result, plus one high-precision
// signal taken straight from the question text. PURE: node-sql-parser over the
// datasource dialect, no LLM call.
//
// Known limitations (next to the code that owns them):
// - The intent is the model's DECLARATION, not the truth. This catches a SQL that
//   contradicts what the model said it would do; it cannot catch a wrong reading
//   of the question (a wrong intent that matches a wrong SQL passes).
// - Time grain / window detection is syntactic (date functions, date literals,
//   INTERVAL arithmetic). A window hidden in a subquery or built from a parameter
//   is not recognized and passes.
// - A false rejection costs one extra LLM round (the SQL is regenerated with the
//   mismatch fed back), so every checkpoint has its own runtime switch.
import { Parser } from 'node-sql-parser';
import type { SqlIntent } from '../llm/sql-intent';

export type { SqlIntent };

/** Datasource type → node-sql-parser grammar. The callers pass the raw
 *  Datasource.type (`pg`, `excel`), which the parser rejected as an unknown
 *  database — the error was swallowed as "unparseable", so every check was
 *  silently disabled for PostgreSQL and Excel datasources. */
const DIALECT_ALIASES: Record<string, string> = {
  pg: 'Postgresql',
  postgres: 'Postgresql',
  postgresql: 'Postgresql',
  excel: 'Postgresql', // imported sheets run on the app's PostgreSQL
  mysql: 'MySQL',
  mariadb: 'MySQL',
  sqlite: 'Sqlite',
};

function parserDialect(dialect: string): string {
  return DIALECT_ALIASES[(dialect ?? '').trim().toLowerCase()] ?? dialect;
}

export type IntentCheckName =
  | 'top_n'
  | 'time_range'
  | 'time_grain'
  | 'comparison'
  | 'group_by';

export interface IntentCheckFlags {
  topN: boolean;
  timeRange: boolean;
  timeGrain: boolean;
  comparison: boolean;
  groupBy: boolean;
}

/** Localized reasons — supplied by the caller (chat-messages). */
export interface IntentCheckMessages {
  topN: (want: number, got: number | null) => string;
  timeRange: (literal: string, start: string, end: string) => string;
  timeGrain: (grain: string) => string;
  comparison: () => string;
  groupBy: (missing: string[]) => string;
}

export interface IntentCheckInput {
  sql: string;
  intent?: SqlIntent | null;
  question: string;
  /** Datasource type: mysql | postgresql | sqlite. */
  dialect: string;
  flags: IntentCheckFlags;
  messages: IntentCheckMessages;
}

export interface IntentViolation {
  check: IntentCheckName;
  message: string;
}

const parser = new Parser();

const TOP_N_PATTERNS: RegExp[] = [
  // 前 10 名 / 前10 — but not 前3个月 / 前 7 天 (a time span, not a row count)
  /前\s*(\d{1,6})(?!\s*(?:年|个?月|天|日|周|星期|季度|小时|分钟))/g,
  /\btop\s*(\d{1,6})/gi, // word boundary: 'laptop 5' is not a row count
  /(\d{1,6})\s*行/g,
];

/** The row cap the question itself names (「前 N」「top N」「N 行」), or null. */
export function questionTopN(question: string): number | null {
  let best: number | null = null;
  for (const pattern of TOP_N_PATTERNS) {
    for (const match of question.matchAll(pattern)) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n >= 1 && (best === null || n < best)) {
        best = n;
      }
    }
  }
  return best;
}

const DATE_LITERAL =
  /'(\d{4})(?:[-/.](\d{1,2})[-/.](\d{1,2})|(\d{2})(\d{2}))(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?'/g;

/** Every quoted date literal in the SQL, normalized to YYYY-MM-DD. */
export function dateLiterals(sql: string): string[] {
  const out: string[] = [];
  for (const m of sql.matchAll(DATE_LITERAL)) {
    const month = m[2] ?? m[4];
    const day = m[3] ?? m[5];
    out.push(`${m[1]}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`);
  }
  return out;
}

function toIsoDate(value: string | undefined): string | null {
  if (!value) return null;
  const m = /^(\d{4})(?:[-/.](\d{1,2})[-/.](\d{1,2})|(\d{2})(\d{2}))/.exec(
    value.trim(),
  );
  if (!m) return null;
  const month = m[2] ?? m[4];
  const day = m[3] ?? m[5];
  return `${m[1]}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/** ISO date ± n days. */
function shiftDay(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

interface SelectAst {
  type?: string;
  limit?: { value?: unknown } | null;
  union?: unknown;
  groupby?: unknown;
  [key: string]: unknown;
}

function firstSelect(ast: unknown): SelectAst | null {
  const node: unknown = Array.isArray(ast) ? (ast[0] as unknown) : ast;
  return node != null && typeof node === 'object' ? (node as SelectAst) : null;
}

/** Outermost LIMIT (MySQL `LIMIT o, n` → n); null when absent or not a plain number. */
function outerLimit(select: SelectAst): number | null {
  const value = select.limit?.value;
  if (value == null) return null;
  const last: unknown = Array.isArray(value)
    ? (value[value.length - 1] as unknown)
    : value;
  if (
    last != null &&
    typeof last === 'object' &&
    (last as { type?: string }).type === 'number'
  ) {
    const n = Number((last as { value?: unknown }).value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function nodeText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'object') {
    if ((node as { type?: string }).type === 'column_ref') {
      return columnText((node as { column?: unknown }).column);
    }
    try {
      return JSON.stringify(node);
    } catch {
      return '';
    }
  }
  return '';
}

/** Column name of a column_ref: mysql / sqlite give a string (or
 *  `['table', 'column']`), postgresql gives `{ expr: { value } }`. */
function columnText(column: unknown): string {
  if (typeof column === 'string') return column;
  if (Array.isArray(column)) return column.map(columnText).join('.');
  if (column != null && typeof column === 'object') {
    const o = column as { expr?: unknown; value?: unknown };
    if (typeof o.value === 'string') return o.value;
    return columnText(o.expr);
  }
  return '';
}

/** Lower-cased text of every outer GROUP BY expression. The parser returns
 *  `{ columns: [...], modifiers: [...] }`; an array is accepted too. */
function groupByTexts(select: SelectAst): string[] {
  const raw = select.groupby;
  const groups = Array.isArray(raw)
    ? raw
    : raw != null &&
        typeof raw === 'object' &&
        Array.isArray((raw as { columns?: unknown }).columns)
      ? (raw as { columns: unknown[] }).columns
      : [];
  const out: string[] = [];
  for (const g of groups) {
    if (g != null && typeof g === 'object' && 'expr' in (g as object)) {
      out.push(nodeText((g as { expr: unknown }).expr).toLowerCase());
    } else {
      out.push(nodeText(g).toLowerCase());
    }
  }
  return out;
}

type Grain = 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';

// The text is the lower-cased AST JSON of the GROUP BY expression: function
// names appear as "name":"…", quoted arguments as "value":"…". Patterns are
// ordered fine → coarse so 'yyyy-mm' is a month and never falls through to year.
const GRAIN_PATTERNS: Array<[Grain, RegExp]> = [
  ['quarter', /\bquarter\b/],
  ['week', /\bweek\b/],
  ['hour', /\bhour\b/],
  ['day', /%y-%m-%d|yyyy-mm-dd|\bday\b|\bdate\b/],
  ['month', /"%y-%m"|yyyy-mm(?!-dd)|\bmonth\b/],
  ['year', /"%y"|yyyy(?!-mm)|\byear\b/],
];

const TIMEISH_COLUMN =
  /(date|time|day|month|year|_at\b|created|updated|timestamp)/;

/** Which time grain a GROUP BY expression encodes; 'time-ish' when it only
 *  references a time-named column; null when it is not a time grouping. */
function detectGrain(text: string): Grain | 'time-ish' | null {
  for (const [grain, pattern] of GRAIN_PATTERNS) {
    if (pattern.test(text)) return grain;
  }
  return TIMEISH_COLUMN.test(text) ? 'time-ish' : null;
}

function normalizeGrain(value: string): Grain | null {
  const g = value.trim().toLowerCase();
  if (
    g === 'hour' ||
    g === 'day' ||
    g === 'week' ||
    g === 'month' ||
    g === 'quarter' ||
    g === 'year'
  ) {
    return g;
  }
  if (/月/.test(g)) return 'month';
  if (/年/.test(g)) return 'year';
  if (/周/.test(g)) return 'week';
  if (/日|天/.test(g)) return 'day';
  return null;
}

/** Run the enabled checks; an unparseable SQL yields no violation (the safety
 *  gate owns that failure). */
export function verifySqlIntent(input: IntentCheckInput): IntentViolation[] {
  const { sql, intent, question, dialect, flags, messages } = input;
  if (!intent && !flags.topN) return [];
  let ast: unknown;
  try {
    ast = parser.astify(sql, { database: parserDialect(dialect) });
  } catch {
    return [];
  }
  const select = firstSelect(ast);
  if (!select) return [];
  const out: IntentViolation[] = [];

  if (flags.topN) {
    const declared = intent?.top_n;
    const fromQuestion = questionTopN(question);
    const want =
      declared != null && fromQuestion != null
        ? Math.min(declared, fromQuestion)
        : (declared ?? fromQuestion);
    if (want != null) {
      // A UNION has no single outer LIMIT; leave it to the other checks.
      if (select.union == null) {
        const limit = outerLimit(select);
        if (limit == null || limit > want) {
          out.push({ check: 'top_n', message: messages.topN(want, limit) });
        }
      }
    }
  }

  if (flags.timeGrain && intent?.time_grain) {
    const grain = normalizeGrain(intent.time_grain);
    if (grain) {
      const found = groupByTexts(select).map(detectGrain);
      if (!found.some((g) => g !== null)) {
        out.push({
          check: 'time_grain',
          message: messages.timeGrain(grain),
        });
      } else {
        const detected = found.filter(
          (g): g is Grain => g != null && g !== 'time-ish',
        );
        if (detected.length > 0 && !detected.includes(grain)) {
          out.push({
            check: 'time_grain',
            message: messages.timeGrain(grain),
          });
        }
      }
    }
  }

  const literals = dateLiterals(sql);
  if (flags.timeRange && intent?.time_range) {
    // Exclusive-bound tolerance: `> start-1d` and `< end+1d` still select
    // exactly [start, end], so those two literals are not stray.
    const start = toIsoDate(intent.time_range.start);
    const end = toIsoDate(intent.time_range.end);
    const lower = start == null ? null : shiftDay(start, -1);
    const upper = end == null ? null : shiftDay(end, 1);
    const stray = literals.find(
      (lit) => (lower != null && lit < lower) || (upper != null && lit > upper),
    );
    if (stray) {
      out.push({
        check: 'time_range',
        message: messages.timeRange(stray, start ?? '…', end ?? '…'),
      });
    }
  }

  if (flags.comparison && intent?.comparison) {
    // One window already carries two bound literals, so "two windows" needs
    // four distinct dates, or interval arithmetic / a UNION.
    const twoWindows =
      new Set(literals).size >= 4 ||
      /\binterval\b|\bdate_sub\b|\bdate_add\b|\bunion\b/i.test(sql);
    if (!twoWindows) {
      out.push({ check: 'comparison', message: messages.comparison() });
    }
  }

  if (flags.groupBy && intent?.group_by?.length) {
    const groups = groupByTexts(select).map((g) =>
      g.replace(/[^a-z0-9_]/g, ''),
    );
    const missing = intent.group_by.filter(
      (name: string) => !groups.some((g) => g.includes(name.toLowerCase())),
    );
    if (missing.length > 0) {
      out.push({
        check: 'group_by',
        message: messages.groupBy(missing),
      });
    }
  }
  return out;
}

/** Pick the five per-check switches out of the runtime config. */
export function intentCheckFlags(cfg: {
  intentCheckTopN: boolean;
  intentCheckTimeRange: boolean;
  intentCheckTimeGrain: boolean;
  intentCheckComparison: boolean;
  intentCheckGroupBy: boolean;
}): IntentCheckFlags {
  return {
    topN: cfg.intentCheckTopN,
    timeRange: cfg.intentCheckTimeRange,
    timeGrain: cfg.intentCheckTimeGrain,
    comparison: cfg.intentCheckComparison,
    groupBy: cfg.intentCheckGroupBy,
  };
}

/** Adapt the localized chat messages to the checker's message set. */
export function intentCheckMessages(msgs: {
  intentTopN: IntentCheckMessages['topN'];
  intentTimeRange: IntentCheckMessages['timeRange'];
  intentTimeGrain: IntentCheckMessages['timeGrain'];
  intentComparison: IntentCheckMessages['comparison'];
  intentGroupBy: IntentCheckMessages['groupBy'];
}): IntentCheckMessages {
  return {
    topN: (want, got) => msgs.intentTopN(want, got),
    timeRange: (literal, start, end) =>
      msgs.intentTimeRange(literal, start, end),
    timeGrain: (grain) => msgs.intentTimeGrain(grain),
    comparison: () => msgs.intentComparison(),
    groupBy: (missing) => msgs.intentGroupBy(missing),
  };
}
