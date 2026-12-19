import { Parser } from 'node-sql-parser';
import type { EngineType } from '../llm/ai-question';

/**
 * Verifies that every row-permission WHERE fragment the LLM was asked to merge
 * survived the merge. The merged SQL is parsed with node-sql-parser under the
 * datasource's dialect and each `{table, filter}` fragment must exist as AND
 * leaves inside a query scope that references that table (outer WHERE, or the
 * WHERE of the subquery / derived table / CTE the table lives in).
 *
 * Fail-closed: anything the checker cannot judge (unparseable SQL, unknown
 * table, unparseable fragment, fragment missing from every candidate scope)
 * is a rejection — the chat pipeline routes that through `onSqlRejected` so
 * the round is retried with feedback instead of executing unfiltered SQL.
 *
 * Known limitation: complex but legitimate merges (exotic AST shapes, rewritten
 * predicates) can be false-rejected; every false rejection costs one extra LLM
 * round. Matching is textual on AND leaves, so semantically equal but
 * syntactically different predicates (e.g. `18.0` vs `18`) also reject.
 */

/** node-sql-parser database id per datasource engine. */
const DIALECTS: Record<EngineType, 'mysql' | 'postgresql' | 'sqlite'> = {
  MySQL: 'mysql',
  PostgreSQL: 'postgresql',
  SQLite: 'sqlite',
};

/** Map an EngineType to the node-sql-parser dialect option. Exported for the
 *  sibling column-permission gate. */
export function dialectOf(
  engine: EngineType,
): 'mysql' | 'postgresql' | 'sqlite' {
  return DIALECTS[engine] ?? 'mysql';
}

export interface RowFilterFragment {
  table: string;
  filter: string;
}

export interface FragmentFailure {
  table: string;
  filter: string;
  /** Machine-readable rejection reason for logs/feedback. */
  reason: string;
}

export interface FragmentVerifyResult {
  ok: boolean;
  failures: FragmentFailure[];
}

const parser = new Parser();

/** A query scope: the tables/aliases visible in one SELECT and its WHERE. */
interface Scope {
  tables: Set<string>;
  /** alias (lower-case) → physical table, for FROM and JOIN references. */
  aliasToTable: Map<string, string>;
  where: unknown;
}

export function verifyFilterFragments(
  sql: string,
  fragments: RowFilterFragment[],
  engine: EngineType,
): FragmentVerifyResult {
  const dialect = DIALECTS[engine];
  if (!dialect) {
    // Unknown/missing engine — refuse to judge, fail closed.
    return {
      ok: false,
      failures: [{ table: '', filter: '', reason: 'unknown_engine' }],
    };
  }
  const failures: FragmentFailure[] = [];
  let ast: unknown;
  try {
    ast = parser.astify(sql, { database: dialect });
  } catch {
    return {
      ok: false,
      failures: [{ table: '', filter: '', reason: 'sql_unparseable' }],
    };
  }
  const scopes: Scope[] = [];
  collectScopes(ast, scopes, new Set());
  for (const fragment of fragments) {
    const failure = verifyFragment(fragment, scopes, dialect);
    if (failure) failures.push(failure);
  }
  return { ok: failures.length === 0, failures };
}

function verifyFragment(
  fragment: RowFilterFragment,
  scopes: Scope[],
  dialect: string,
): FragmentFailure | null {
  const table = fragment.table.toLowerCase();
  const candidates = scopes.filter((s) => s.tables.has(table));
  if (candidates.length === 0) {
    return { ...fragment, reason: 'table_not_found' };
  }
  let fragWhere: unknown;
  try {
    const probe = parser.astify(
      // Wrap the bare fragment in a probe SELECT; every supported dialect
      // accepts this shape and yields the condition under `.where`.
      `SELECT 1 AS probe WHERE ${fragment.filter}`,
      { database: dialect },
    ) as { where?: unknown };
    fragWhere = probe.where ?? null;
  } catch {
    return { ...fragment, reason: 'fragment_unparseable' };
  }
  if (fragWhere === null) {
    return { ...fragment, reason: 'fragment_unparseable' };
  }
  // Fragment qualifiers: its own table (the fragments name the physical table)
  // plus nothing else — getRowFilters fragments carry table or bare columns.
  const fragLeaves = andLeaves(fragWhere).map((leaf) =>
    normalizeLeaf(leaf, new Set([table])),
  );
  // The fragment passes only if EVERY leaf survives as an AND leaf in EVERY
  // scope that reads the table — a scope without the filter (a dead CTE, a
  // UNION branch, a select-list subquery, an unfiltered outer read) reads the
  // table unfiltered. An OR-wrapped, commented-out or dead-path fragment never
  // shows up as AND leaves, so it fails here too.
  for (const scope of candidates) {
    if (!scope.where) return { ...fragment, reason: 'fragment_missing' };
    // Only qualifiers that resolve to the fragment's table are stripped: a
    // leaf on another table's same-named column (`o.dept = 'x'`) must not
    // satisfy the `users` fragment.
    const qualifiers = new Set([table]);
    for (const [alias, aliasTable] of scope.aliasToTable) {
      if (aliasTable === table) qualifiers.add(alias);
    }
    const sqlLeaves = andLeaves(scope.where).map((leaf) =>
      normalizeLeaf(leaf, qualifiers),
    );
    const survives = fragLeaves.every(
      (leaf) => leaf !== '' && sqlLeaves.includes(leaf),
    );
    if (!survives) return { ...fragment, reason: 'fragment_missing' };
  }
  return null;
}

/** Recursively collect every SELECT scope (top level, subqueries, derived
 *  tables, CTE bodies). node-sql-parser wraps subqueries either directly
 *  (`stmt`, postgresql CTEs) or under an `ast` key (mysql subqueries), so
 *  both shapes are collected. */
function collectScopes(
  node: unknown,
  scopes: Scope[],
  seen: Set<unknown>,
): void {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  const obj = node as Record<string, unknown>;
  if (obj.type === 'select') scopes.push(selectScope(obj));
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') collectScopes(value, scopes, seen);
  }
}

function selectScope(sel: Record<string, unknown>): Scope {
  const tables = new Set<string>();
  const aliasToTable = new Map<string, string>();
  const refs = [
    ...((Array.isArray(sel.from) ? sel.from : []) as unknown[]),
    ...((Array.isArray(sel.join) ? sel.join : []) as unknown[]),
  ];
  for (const ref of refs) {
    const r = ref as { table?: unknown; as?: unknown };
    if (typeof r.table !== 'string') continue; // derived table / function call
    const table = r.table.toLowerCase();
    tables.add(table);
    if (typeof r.as === 'string') {
      aliasToTable.set(r.as.toLowerCase(), table);
    }
  }
  return { tables, aliasToTable, where: sel.where ?? null };
}

/** Split a WHERE tree into AND leaves. Any OR subtree stays whole — a
 *  fragment wrapped in OR therefore never matches the outer AND leaves. */
function andLeaves(expr: unknown): unknown[] {
  const e = expr as {
    type?: string;
    operator?: string;
    left?: unknown;
    right?: unknown;
  } | null;
  if (e && e.type === 'binary_expr' && e.operator === 'AND') {
    return [...andLeaves(e.left), ...andLeaves(e.right)];
  }
  return [expr];
}

/** Normalize a leaf for textual comparison: SQL-render it, lowercase, strip
 *  quotes, strip table/alias qualifiers, drop parentheses, squash whitespace.
 *  An unrenderable expression normalizes to '' which matches nothing —
 *  fail closed. */
function normalizeLeaf(expr: unknown, qualifiers: Set<string>): string {
  let text: string;
  try {
    text = String(parser.exprToSQL(expr) ?? '');
  } catch {
    return '';
  }
  if (!text) return '';
  text = text.toLowerCase();
  // Strip identifier quotes (backtick / double quote) AND string-literal
  // quotes: RowPermissionService fragments escape values as strings while a
  // merged SQL may keep them numeric (`age > '18'` vs `age > 18`).
  text = text.replace(/[`"']/g, '');
  if (qualifiers.size > 0) {
    // Longest first, and the alternation is grouped before the dot: without
    // the group the dot bound to the LAST alternative only, so `o` was
    // stripped from `orders.dept` and every other alias lost its dot.
    const alt = [...qualifiers]
      .sort((a, b) => b.length - a.length)
      .map((q) => q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');
    text = text.replace(new RegExp(`\\b(?:(?:${alt})\\.)+`, 'g'), '');
  }
  // Parentheses on AND-split leaves carry no semantics for comparison.
  text = text.replace(/[()]/g, '');
  return text.replace(/\s+/g, ' ').trim();
}
