// liked-sql-aggregates — the atomic aggregates a generated SQL computes
// (semantic-layer dev plan M8). The SQL of an answer a user 👍'd is the most
// reliable source of atomic-metric candidates: whatever `SUM(t.col)` it ran is
// a measure somebody wanted. PURE: node-sql-parser under the datasource
// dialect (same helpers as the SQL gates), no I/O, no LLM.
//
// What counts: an aggregate function in the outer SELECT list (also inside a
// plain function such as ROUND(SUM(x), 2)) whose single argument is a column
// of a FROM / JOIN table — `SUM(o.amount)`, `COUNT(DISTINCT c.id)` →
// COUNT_DISTINCT — with aliases resolved and an unqualified column attributed
// only when the statement reads exactly one table.
// What never counts: COUNT(*), DISTINCT on a non-COUNT aggregate, a window
// aggregate (OVER), a column that cannot be attributed (unqualified over
// several tables, a subquery / CTE column), aggregates in subqueries, HAVING
// or ORDER BY, an unparsable statement (reported, never thrown).
//
// Known limitations (next to the code that owns them): single-column
// aggregates only — SUM(a + b), SUM(a * b) or an aggregate of an expression
// is not a metric; the SQL is taken as written (a UNION's later branches and
// CTE bodies are not inspected); a 👍 is a weak label (the user may have liked
// the chart) — the evidence count is the only signal.
import { Parser } from 'node-sql-parser';
import type { EngineType } from '../llm/ai-question';
import { dialectOf } from '../chat/filter-fragment-verify';
import {
  identifier,
  isNode,
  outerSelect,
  tableRefs,
} from '../chat/sql-filter-domain-verify';
import type { AtomicAggregation } from './semantic-proposal';

export interface SqlAggregate {
  aggregation: AtomicAggregation;
  /** Physical table; null only when the column could not be attributed. */
  table: string | null;
  column: string;
}

export interface SqlAggregateScan {
  /** Distinct (aggregation, table, column) triples, statement order. */
  aggregates: SqlAggregate[];
  /** Aggregates dropped because their column had no single owning table. */
  unattributed: number;
  skipped?: 'unparsable';
}

const AGGREGATIONS: Record<string, AtomicAggregation> = {
  SUM: 'SUM',
  COUNT: 'COUNT',
  AVG: 'AVG',
  MAX: 'MAX',
  MIN: 'MIN',
};

type Node = Record<string, unknown> | null | undefined;

/** Every aggr_func node of a SELECT-list expression, nested functions included. */
function aggregateNodes(
  node: unknown,
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (!isNode(node)) return out;
  if (node.type === 'aggr_func') {
    out.push(node);
    return out;
  }
  for (const key of ['expr', 'left', 'right', 'value', 'args']) {
    const child = node[key];
    if (Array.isArray(child)) child.forEach((c) => aggregateNodes(c, out));
    else aggregateNodes(child, out);
  }
  return out;
}

/** The SELECT-list expressions of the outer SELECT (mysql / sqlite put the
 *  expression directly, postgresql wraps it as `{ type: 'expr', expr }`). */
function selectExpressions(sel: Node): unknown[] {
  const columns = Array.isArray(sel?.columns) ? (sel.columns as unknown[]) : [];
  return columns.map((c) => (isNode(c) && c.type === 'expr' ? c.expr : c));
}

export function extractSqlAggregates(
  sql: string,
  engine: EngineType,
): SqlAggregateScan {
  let sel: Node;
  try {
    sel = outerSelect(
      new Parser().astify(sql, { database: dialectOf(engine) }),
    );
  } catch {
    return { aggregates: [], unattributed: 0, skipped: 'unparsable' };
  }
  const empty: SqlAggregateScan = { aggregates: [], unattributed: 0 };
  if (!sel) return { ...empty, skipped: 'unparsable' };
  const refs = tableRefs(sel);
  const physical = [...refs.tables];
  const only = physical.length === 1 ? physical[0] : null;
  const aggregates: SqlAggregate[] = [];
  const seen = new Set<string>();
  let unattributed = 0;
  for (const expr of selectExpressions(sel)) {
    for (const fn of aggregateNodes(expr)) {
      const name = typeof fn.name === 'string' ? fn.name.toUpperCase() : '';
      const aggregation = AGGREGATIONS[name];
      // a window aggregate ranks rows, it does not measure them
      if (!aggregation || fn.over) continue;
      const args = isNode(fn.args) ? fn.args : null;
      const arg = args?.expr;
      const distinct = typeof args?.distinct === 'string';
      if (distinct && name !== 'COUNT') continue; // SUM(DISTINCT x) is not atomic
      if (!isNode(arg) || arg.type !== 'column_ref') continue; // COUNT(*), SUM(expr)
      const column = identifier(arg.column);
      if (!column) continue;
      let table: string | null = null;
      const raw = isNode(arg.table) ? identifier(arg.table) : arg.table;
      if (typeof raw === 'string' && raw) {
        const key = raw.toLowerCase();
        table = refs.aliases.get(key) ?? (refs.tables.has(key) ? key : null);
      } else {
        table = only;
      }
      if (!table) {
        unattributed++;
        continue;
      }
      const final: SqlAggregate = {
        aggregation: distinct ? 'COUNT_DISTINCT' : aggregation,
        table,
        column,
      };
      const key = `${final.aggregation}|${final.table}|${final.column.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        aggregates.push(final);
      }
    }
  }
  return { aggregates, unattributed };
}
