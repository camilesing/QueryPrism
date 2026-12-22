/** Join fan-out verify — the SQL retry gate `join_fanout` (semantic-layer dev
 *  plan M4; NVIDIA auto-ontology TEXT_TO_SQL_REACT_FANOUT_CHECK, re-implemented).
 *
 *  A JOIN whose key column repeats on BOTH sides multiplies rows — every SUM /
 *  COUNT over it is inflated by the fan-out. The regression suite only sees this
 *  after the fact (`row_count_inflated`); this gate catches it on the RAW SQL
 *  before execution. Only what profiling can PROVE is flagged: an aggregate
 *  statement (aggregate function or GROUP BY in the outer SELECT) with a
 *  single-column equality JOIN whose two columns both carry `false` evidence
 *  (a sample of each shows duplicates). One side being key-like (primary key,
 *  a relation-graph key side, or >= 95% unique in the sample) passes; a side
 *  that cannot be judged (`null`) passes.
 *
 *  PURE: node-sql-parser under the datasource dialect, same as
 *  sql-filter-domain-verify.ts. FAILS OPEN: an unparsable statement, a
 *  non-SELECT, a multi-column / non-equality / USING join, a column that does
 *  not resolve to a FROM/JOIN table and a non-aggregate query are never
 *  violations.
 *
 *  Known limitations (next to the code that owns them): a sample can prove
 *  duplicates but never uniqueness — the unique side rests on PK / graph /
 *  sample evidence; a false rejection costs one LLM round; JOINs inside CTEs
 *  and derived tables are not inspected; `USING` joins are skipped; an
 *  evidence lookup is by `table.column` of the physical table (aliases are
 *  resolved first). */
import { Parser } from 'node-sql-parser';
import type { EngineType } from '../llm/ai-question';
import { dialectOf } from './filter-fragment-verify';
import {
  identifier,
  isNode,
  outerSelect,
  tableRefs,
} from './sql-filter-domain-verify';

export interface JoinSide {
  table: string;
  column: string;
}
export interface JoinPair {
  left: JoinSide;
  right: JoinSide;
}
/** true = key-like (unique), false = duplicates seen, null = unknown. */
export type KeyEvidence = boolean | null;
export interface EvidencedJoin extends JoinPair {
  leftKeyLike: KeyEvidence;
  rightKeyLike: KeyEvidence;
}
export interface FanoutViolation {
  left: JoinSide;
  right: JoinSide;
}
export interface JoinParse {
  pairs: JoinPair[];
  /** The outer SELECT aggregates (aggregate function or GROUP BY). */
  aggregate: boolean;
  skipped?: 'unparsable';
}
export interface FanoutVerification {
  ok: boolean;
  violations: FanoutViolation[];
  /** JOIN pairs judged. */
  checked: number;
  skipped?: 'unparsable' | 'not_aggregate';
}

type Node = Record<string, unknown> | null | undefined;

/** A column_ref as `{table, column}` with the alias resolved to the physical
 *  table (lower-cased both). null for anything that is not a plain column. */
function columnSide(
  node: unknown,
  refs: ReturnType<typeof tableRefs>,
): JoinSide | null {
  if (!isNode(node) || node.type !== 'column_ref') return null;
  const column = identifier(node.column);
  if (!column) return null;
  const raw = isNode(node.table) ? identifier(node.table) : node.table;
  if (typeof raw !== 'string' || !raw) return null;
  const key = raw.toLowerCase();
  const table = refs.aliases.get(key) ?? (refs.tables.has(key) ? key : null);
  return table ? { table, column: column.toLowerCase() } : null;
}

/** Parse the statement's outer SELECT: every single-column equality JOIN of a
 *  FROM/JOIN table (`ON a.x = b.y`) plus whether the query aggregates. */
export function parseJoins(sql: string, engine: EngineType): JoinParse {
  let sel: Node;
  try {
    sel = outerSelect(
      new Parser().astify(sql, { database: dialectOf(engine) }),
    );
  } catch {
    return { pairs: [], aggregate: false, skipped: 'unparsable' };
  }
  if (!sel) return { pairs: [], aggregate: false, skipped: 'unparsable' };
  const refs = tableRefs(sel);
  const pairs: JoinPair[] = [];
  // node-sql-parser nests JOINs as `from` entries carrying `join` + `on`
  const from = Array.isArray(sel.from) ? (sel.from as unknown[]) : [];
  for (const src of from) {
    const on = isNode(src) ? src.on : null;
    // AND chains, inequalities and USING carry no single equality → pass
    if (!isNode(on) || on.type !== 'binary_expr' || on.operator !== '=')
      continue;
    const left = columnSide(on.left, refs);
    const right = columnSide(on.right, refs);
    if (left && right) pairs.push({ left, right });
  }
  const columns = Array.isArray(sel.columns) ? (sel.columns as unknown[]) : [];
  const aggregate =
    columns.some(
      (c) =>
        (isNode(c) && c.type === 'aggr_func') ||
        (isNode(c) && isNode(c.expr) && c.expr.type === 'aggr_func'),
    ) || !!sel.groupby;
  return { pairs, aggregate };
}

/** Judge parsed pairs against per-side evidence: a pair violates when BOTH
 *  sides are `false` and the query aggregates. */
export function judgeFanout(
  pairs: readonly JoinPair[],
  aggregate: boolean,
  keyLikeOf: (side: JoinSide) => KeyEvidence,
): FanoutVerification {
  if (!aggregate)
    return { ok: true, violations: [], checked: 0, skipped: 'not_aggregate' };
  const violations: FanoutViolation[] = [];
  for (const p of pairs) {
    if (keyLikeOf(p.left) === false && keyLikeOf(p.right) === false) {
      violations.push({ left: p.left, right: p.right });
    }
  }
  return { ok: violations.length === 0, violations, checked: pairs.length };
}

const sideKey = (s: JoinSide) => `${s.table}.${s.column}`;

/** The plan's shape: parse, then judge with the caller's per-join evidence. */
export function verifyJoinFanout(input: {
  sql: string;
  engine: EngineType;
  joins: readonly EvidencedJoin[];
}): FanoutVerification {
  const parse = parseJoins(input.sql, input.engine);
  if (parse.skipped)
    return { ok: true, violations: [], checked: 0, skipped: parse.skipped };
  const evidence = new Map<string, KeyEvidence>();
  for (const j of input.joins) {
    evidence.set(sideKey(j.left), j.leftKeyLike);
    evidence.set(sideKey(j.right), j.rightKeyLike);
  }
  return judgeFanout(
    parse.pairs,
    parse.aggregate,
    (s) => evidence.get(sideKey(s)) ?? null,
  );
}

/** The LLM feedback for a rejected round (`{sql_feedback}`) — same language
 *  as the other gate texts (renderDomainFeedback). */
export function renderFanoutFeedback(
  violations: readonly FanoutViolation[],
): string {
  return violations
    .map(
      (v) =>
        `JOIN ${sideKey(v.left)} = ${sideKey(v.right)} joins on columns with duplicate ` +
        `values on BOTH sides, so the join inflates the row count and any aggregate ` +
        `over it. Join on the primary / unique key instead, or aggregate ${v.right.table} ` +
        `by its join key before joining.`,
    )
    .join('\n');
}
