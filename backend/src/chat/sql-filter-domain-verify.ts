/** Filter value-domain verify — the SQL retry gate `filter_value_domain`.
 *
 *  BEFORE a generated SQL runs, every string / number literal that an
 *  equality (`=`) or `IN` predicate applies to a DIMENSION field with a
 *  COMPLETE cached enum domain (`FieldSemantic.enumValues`, backfilled only
 *  while the distinct count stays under `semantic.enum_max_values`) must be
 *  one of the domain values. A literal outside the domain can only yield an
 *  empty or wrong result, so the round is rejected: while a clarify pause is
 *  allowed the run pauses with the values card at once (chat.service.ts,
 *  clarify-pause.ts); otherwise the closest domain values are fed back to
 *  the LLM (renderDomainFeedback) and the round is regenerated.
 *
 *  Opt-in (`domain_check.enabled`, default OFF — its false-positive rate is
 *  to be measured before it is turned on) and FAILS OPEN: an unsupported
 *  dialect, an unparsable statement, a predicate under OR / NOT (not a hard
 *  filter), a non-plain literal (function, CAST, parameter, subquery) and a
 *  column without a resolvable domain all pass untouched.
 *  Every SELECT of the statement is inspected on its own FROM / JOIN — the
 *  outer one, each CTE body, derived tables and subqueries (GATE-DOMAIN: a
 *  rejected literal used to slip through on the retry by moving into a CTE).
 *  A round that still compares a PREVIOUSLY rejected column to the same
 *  literal — in any shape the parser does not read, e.g. under OR or a
 *  function — is rejected again (`repeatViolations`).
 *  Known limitations: JOIN ... ON predicates are not inspected; a column read
 *  through a CTE or derived-table alias resolves to no domain and passes; an
 *  OR / NOT-wrapped or function-wrapped predicate is not a hard filter and
 *  passes unless the same column/literal pair was rejected in an earlier round
 *  of the run; the comparison is exact after trim (numbers compare numerically), so a
 *  case-only difference is a violation even on a case-insensitive collation;
 *  aliases resolve from the FROM / JOIN clauses of the same SELECT only; a
 *  domain stays complete only while the table does — a value inserted after
 *  the last collect is rejected (the LLM round then picks a stale "closest"
 *  value). */
import { Parser } from 'node-sql-parser';
import type { EngineType } from '../llm/ai-question';
import { dialectOf } from './filter-fragment-verify';

/** A complete enum domain of one dimension field (SemanticService.enumDomains). */
export interface EnumDomain {
  tableName: string;
  fieldName: string;
  values: string[];
}

export interface DomainViolation {
  table: string;
  column: string;
  /** The offending literal, as text. */
  literal: string;
  /** The closest domain values, nearest first (at most `maxCandidates`). */
  candidates: string[];
}

export interface DomainVerification {
  /** false = at least one literal outside its domain. */
  ok: boolean;
  violations: DomainViolation[];
  /** Literals that were compared against a domain. */
  checked: number;
  /** Set when the statement was not inspected at all (fail-open). */
  skipped?: 'unparsable';
}

export interface DomainVerifyOptions {
  maxCandidates?: number;
}

const DEFAULT_MAX_CANDIDATES = 3;

type Node = Record<string, unknown> | null | undefined;

export function isNode(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The first (outer) SELECT of a parsed statement — mysql returns one
 *  object, postgresql / sqlite an array; WITH / INSERT are skipped. The AST
 *  helpers below are exported for the sibling sql-join-fanout-verify.ts. */
export function outerSelect(ast: unknown): Node {
  const first: unknown = Array.isArray(ast) ? ast[0] : ast;
  if (!isNode(first) || first.type !== 'select') return null;
  return first;
}

/** `table` / `column` identifiers: a plain string, or the `{ expr: { value } }`
 *  form postgresql (and quoted mysql identifiers) use. */
export function identifier(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (isNode(v) && isNode(v.expr) && typeof v.expr.value === 'string') {
    return v.expr.value;
  }
  if (isNode(v) && typeof v.table === 'string') return v.table;
  return null;
}

/** alias (lower-cased) → physical table, plus the physical tables, from
 *  FROM and JOIN of one SELECT. */
export function tableRefs(sel: Node): {
  aliases: Map<string, string>;
  tables: Set<string>;
} {
  const aliases = new Map<string, string>();
  const tables = new Set<string>();
  const sources: unknown[] = [
    ...(Array.isArray(sel?.from) ? (sel.from as unknown[]) : []),
    ...(Array.isArray(sel?.join) ? (sel.join as unknown[]) : []),
  ];
  for (const src of sources) {
    if (!isNode(src)) continue;
    const table = identifier(src.table);
    if (!table) continue; // derived table / subquery
    const alias = typeof src.as === 'string' ? src.as : null;
    if (alias) aliases.set(alias.toLowerCase(), table);
    tables.add(table.toLowerCase());
  }
  return { aliases, tables };
}

interface FilterLiteral {
  qualifier: string | null;
  column: string | null;
  literal: string;
}

function literalText(v: unknown): string | null {
  if (!isNode(v)) return null;
  if (v.type === 'single_quote_string' && typeof v.value === 'string') {
    return v.value;
  }
  if (v.type === 'number' && typeof v.value === 'number') {
    return String(v.value);
  }
  if (v.type === 'bool' && typeof v.value === 'boolean') {
    return String(v.value);
  }
  return null;
}

/** AND-connected leaves of a WHERE tree. Anything that is not an AND node
 *  (OR, NOT, a bare predicate) stops the walk: an OR-wrapped predicate is
 *  not a hard filter, so it is left alone. */
function andLeaves(where: unknown): Record<string, unknown>[] {
  if (!isNode(where)) return [];
  if (where.type === 'binary_expr' && where.operator === 'AND') {
    return [...andLeaves(where.left), ...andLeaves(where.right)];
  }
  if (where.type === 'AND') {
    return [...andLeaves(where.left), ...andLeaves(where.right)];
  }
  return [where];
}

/** Literals of `column = literal` / `column IN (literal, …)` predicates. */
function filterLiterals(sel: Node): FilterLiteral[] {
  const out: FilterLiteral[] = [];
  for (const leaf of andLeaves(sel?.where)) {
    if (leaf.type !== 'binary_expr') continue;
    const left = leaf.left;
    if (!isNode(left) || left.type !== 'column_ref') continue;
    const column = identifier(left.column);
    if (!column) continue;
    const qualifier = typeof left.table === 'string' ? left.table : null;
    const right = leaf.right;
    if (leaf.operator === '=') {
      const text = literalText(right);
      if (text !== null) out.push({ qualifier, column, literal: text });
    } else if (
      leaf.operator === 'IN' &&
      isNode(right) &&
      right.type === 'expr_list'
    ) {
      const items: unknown[] = Array.isArray(right.value) ? right.value : [];
      const texts = items.map(literalText);
      // a mixed list (subquery, column, function) is not a plain value list
      if (texts.every((t): t is string => t !== null)) {
        for (const text of texts)
          out.push({ qualifier, column, literal: text });
      }
    }
  }
  return out;
}

function sameValue(literal: string, domainValue: string): boolean {
  const a = literal.trim();
  const b = domainValue.trim();
  if (a === b) return true;
  if (
    a !== '' &&
    b !== '' &&
    Number.isFinite(Number(a)) &&
    Number.isFinite(Number(b))
  ) {
    return Number(a) === Number(b);
  }
  return false;
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

/** The domain values nearest to `literal`: normalised edit distance, halved
 *  when one contains the other, exact (case-insensitive) first. */
export function closestValues(
  literal: string,
  values: readonly string[],
  max: number = DEFAULT_MAX_CANDIDATES,
): string[] {
  const l = literal.trim().toLowerCase();
  return [...values]
    .map((v) => {
      const lv = v.trim().toLowerCase();
      let score = levenshtein(l, lv) / Math.max(l.length, lv.length, 1);
      if (l.length > 0 && lv.length > 0 && (lv.includes(l) || l.includes(lv))) {
        score *= 0.5;
      }
      return { v, score };
    })
    .sort((x, y) => x.score - y.score || x.v.localeCompare(y.v))
    .slice(0, max)
    .map((s) => s.v);
}

function domainsFor(
  lit: FilterLiteral,
  domains: readonly EnumDomain[],
  refs: { aliases: Map<string, string>; tables: Set<string> },
): EnumDomain[] {
  const column = lit.column?.toLowerCase();
  if (!column) return [];
  if (lit.qualifier) {
    // an alias resolves to its table; a qualifier that is a table name
    // stands for itself
    const physical =
      refs.aliases.get(lit.qualifier.toLowerCase()) ?? lit.qualifier;
    return domains.filter(
      (d) =>
        d.tableName.toLowerCase() === physical.toLowerCase() &&
        d.fieldName.toLowerCase() === column,
    );
  }
  // unqualified column: the domain of any table this SELECT actually reads
  // (FROM / JOIN) — a CTE or derived table of the same column name never
  // borrows a physical table's domain
  return domains.filter(
    (d) =>
      d.fieldName.toLowerCase() === column &&
      refs.tables.has(d.tableName.toLowerCase()),
  );
}

/** Compare the statement's hard-filter literals against the domains. */
export function verifyFilterValues(
  sql: string,
  engine: EngineType,
  domains: readonly EnumDomain[],
  opts: DomainVerifyOptions = {},
): DomainVerification {
  if (domains.length === 0) return { ok: true, violations: [], checked: 0 };
  let selects: Node[];
  try {
    const ast = new Parser().astify(sql, { database: dialectOf(engine) });
    const outer = outerSelect(ast);
    if (!outer) {
      return { ok: true, violations: [], checked: 0, skipped: 'unparsable' };
    }
    selects = collectSelects(ast);
  } catch {
    return { ok: true, violations: [], checked: 0, skipped: 'unparsable' };
  }
  const max = opts.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const violations: DomainViolation[] = [];
  let checked = 0;
  // outer SELECT first (its verdict reads best in the feedback), then every
  // nested one — each against its own FROM / JOIN, so a CTE body's
  // `status = 'x'` resolves to the physical table it reads
  for (const sel of selects) {
    const refs = tableRefs(sel);
    for (const lit of filterLiterals(sel)) {
      const candidates = domainsFor(lit, domains, refs);
      if (candidates.length === 0) continue;
      checked += 1;
      // in the domain of ANY candidate table → fine; the violation names the
      // first table (an unqualified column shared by two FROM / JOIN tables)
      if (
        candidates.some((d) => d.values.some((v) => sameValue(lit.literal, v)))
      ) {
        continue;
      }
      const d = candidates[0];
      violations.push({
        table: d.tableName,
        column: d.fieldName,
        literal: lit.literal,
        candidates: closestValues(lit.literal, d.values, max),
      });
    }
  }
  return { ok: violations.length === 0, violations, checked };
}

/** Every SELECT node of a parsed statement — the outer one, CTE bodies,
 *  derived tables, subqueries — in document order. A plain deep walk keyed on
 *  `type === 'select'`: node-sql-parser nests them differently per dialect
 *  (`with[].stmt[.ast]`, `from[].expr.ast`, `where` subqueries), and the
 *  string `tableList` / `columnList` entries carry no nodes to confuse it. */
export function collectSelects(node: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(node)) {
    for (const item of node) collectSelects(item, out);
    return out;
  }
  if (!isNode(node)) return out;
  if (node.type === 'select') out.push(node);
  for (const value of Object.values(node)) collectSelects(value, out);
  return out;
}

const escapeRe = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The violations of an EARLIER round whose comparison is still in `sql`:
 *  `column = 'literal'` / `IN (… 'literal' …)` / `LIKE`, whatever the parser
 *  could not read (OR / NOT / function shape, a CTE alias). Textual on
 *  purpose — it backs up the AST pass on the retry rounds (GATE-DOMAIN). */
export function repeatViolations(
  sql: string,
  previous: readonly DomainViolation[],
): DomainViolation[] {
  return previous.filter((v) => {
    const re = new RegExp(
      // `col = 'x'` · `col <> 'x'` · `col LIKE 'x'` · `col IN (…, 'x', …)`
      `\\b${escapeRe(v.column)}\\b\\s*(?:=|<>|!=|<=|>=|<|>|\\b(?:i?like|in)\\b[^)]*)\\s*'${escapeRe(v.literal.replace(/'/g, "''"))}'`,
      'i',
    );
    return re.test(sql);
  });
}

/** The LLM feedback for a rejected round (`{sql_feedback}`): names the field
 *  and the values it may take. */
export function renderDomainFeedback(
  violations: readonly DomainViolation[],
): string {
  return violations
    .map(
      (v) =>
        `Filter value '${v.literal}' for ${v.table}.${v.column} is not one of its ` +
        `possible values. Closest values: ${v.candidates.map((c) => `'${c}'`).join(', ')}. ` +
        `Use one of the existing values or drop the filter.`,
    )
    .join('\n');
}
