import { Parser } from 'node-sql-parser';
import type { EngineType } from '../llm/ai-question';
import { ColumnPermissionDenied } from '../permission/row-permission.service';
import { dialectOf } from './filter-fragment-verify';

/**
 * Verifies that a SQL statement references no column that a column-permission
 * rule denies for the current user. The SQL is parsed with node-sql-parser
 * under the datasource's dialect; every `column_ref` (and `*`) is matched
 * against the per-table deny lists resolved by
 * `RowPermissionService.getColumnPermissions`.
 *
 * Matching rules:
 * - A qualified reference (`u.age` / `users.age`) checks the deny list of the
 *   table the qualifier resolves to (alias or physical name). Unknown
 *   qualifiers (CTE names, schema-qualified shapes) fall back to the union of
 *   all denies — unknown provenance fails closed.
 * - An unqualified reference checks the union of all denies: one conservative
 *   false positive is possible when two tables share a column name and only
 *   one denies it (the generated SQL should qualify columns; documented
 *   limitation).
 * - `*` expands to every column: `SELECT *` (or `t.*`) violates when the
 *   referenced table(s) deny anything — the expansion cannot be proven clean.
 *
 * Fail-closed: unparseable SQL is a violation; an empty deny list short-
 * circuits to ok without parsing (no cost when no column rules apply).
 */

const parser = new Parser();

interface ColumnRef {
  /** Qualifier as written (alias or table name), lowercase; null when bare. */
  qualifier: string | null;
  /** Column name, lowercase; `*` for star references. */
  column: string;
}

export interface ColumnVerifyViolation {
  qualifier: string | null;
  column: string;
  /** The physical table owning the denied column; `*` when resolved via the
   *  union of all denies or when the SQL itself failed to parse. */
  table: string;
}

export type ColumnVerifyResult =
  | { ok: true }
  | { ok: false; violations: ColumnVerifyViolation[] };

/** node-sql-parser stores names as strings (mysql), arrays
 *  (postgresql: ['schema', 'table']) or wrapped quoted identifiers
 *  ({expr: {value: "salary"}}); unwrap and take the last element. */
function nodeName(value: unknown): string {
  let v: unknown = value;
  while (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as { expr?: unknown; value?: unknown };
    v = o.expr !== undefined ? o.expr : o.value;
  }
  if (Array.isArray(v)) v = v[v.length - 1];
  if (typeof v !== 'string') return '';
  return v.replace(/[`"']/g, '').toLowerCase();
}

export function verifyColumnPermissions(
  sql: string,
  deniedColumns: ColumnPermissionDenied[],
  engine: EngineType,
): ColumnVerifyResult {
  if (deniedColumns.length === 0) return { ok: true };

  // Denied columns per physical table + the union used for bare references.
  const byTable = new Map<string, Set<string>>();
  const anywhere = new Set<string>();
  for (const { table, denied } of deniedColumns) {
    const key = table.toLowerCase();
    const set = byTable.get(key) ?? new Set<string>();
    for (const col of denied) {
      const c = col.toLowerCase();
      set.add(c);
      anywhere.add(c);
    }
    byTable.set(key, set);
  }

  let ast: unknown;
  try {
    ast = parser.astify(sql, { database: dialectOf(engine) });
  } catch {
    return {
      ok: false,
      violations: [{ qualifier: null, column: '<parse>', table: '*' }],
    };
  }

  // Walk the AST once: column references plus alias → table resolution.
  const refs: ColumnRef[] = [];
  const aliasToTable = new Map<string, string>();
  const seen = new Set<unknown>();
  (function walk(node: unknown): void {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.type === 'column_ref') {
      const qualifier =
        obj.table === null || obj.table === undefined
          ? null
          : nodeName(obj.table) || null;
      const column = nodeName(obj.column) || '*';
      refs.push({ qualifier, column });
    } else if (
      // FROM / JOIN items: {db, table, as} — mysql items carry no `type`
      // field, so match by shape (a `table` key without a `column` key).
      ('table' in obj || 'expr' in obj) &&
      !('column' in obj) &&
      (obj.type === undefined || obj.type === 'table')
    ) {
      const table = nodeName(obj.table ?? obj.expr);
      const alias = nodeName(obj.as);
      if (table && alias && alias !== table) aliasToTable.set(alias, table);
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') walk(value);
    }
  })(ast);

  for (const ref of refs) {
    if (ref.column === '*') {
      // A star expands to every column of the referenced table(s): qualified
      // → the resolved table; unknown qualifier or bare → every table with
      // denies (the expansion cannot be proven clean).
      const tables: string[] = (() => {
        if (ref.qualifier) {
          const t = aliasToTable.get(ref.qualifier);
          if (t) return [t];
          if (byTable.has(ref.qualifier)) return [ref.qualifier];
        }
        return [...byTable.keys()];
      })();
      for (const t of tables) {
        if ((byTable.get(t)?.size ?? 0) > 0) {
          return {
            ok: false,
            violations: [{ qualifier: ref.qualifier, column: '*', table: t }],
          };
        }
      }
      continue;
    }
    const table = ref.qualifier
      ? (aliasToTable.get(ref.qualifier) ??
        (byTable.has(ref.qualifier) ? ref.qualifier : null))
      : null;
    if (table !== null) {
      if (byTable.get(table)?.has(ref.column)) {
        return {
          ok: false,
          violations: [{ qualifier: ref.qualifier, column: ref.column, table }],
        };
      }
    } else if (anywhere.has(ref.column)) {
      return {
        ok: false,
        violations: [
          { qualifier: ref.qualifier, column: ref.column, table: '*' },
        ],
      };
    }
  }
  return { ok: true };
}
