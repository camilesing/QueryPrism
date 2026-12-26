// SqlSafetyService — validates LLM-generated SQL before it reaches the
// datasource connector. Three layers, belt-and-suspenders (the DbConnector
// also enforces a read-only prefix, but a defense-in-depth check here lets the
// chat pipeline fail fast with a clear SSE error instead of a raw DB throw):
//   1. Read-only prefix guard (SELECT/WITH/SHOW/EXPLAIN/DESCRIBE/PRAGMA only).
//   2. Statement-type denylist over the parsed AST (INSERT/UPDATE/DELETE/DDL
//      anywhere — node-sql-parser's tableList recurses into CTEs/subqueries;
//      CTE-embedded DML is additionally rejected because it fails to parse).
//   3. Table whitelist: every referenced real table must be one of the
//      datasource's checked tables (case-insensitive; CTE names are excluded
//      unless the reference is schema-qualified — `public.orders` is a real
//      table even when a CTE is also called `orders`).
//   Plus three shape rules the parser otherwise lets through: exactly one
//   statement (a batch is reported as an array), no MySQL executable comments
//   (`/*! ... */` hides text from the parser and runs on the server) and no
//   `SELECT ... INTO` (creates a table while starting with SELECT).
//
// Parsing uses the datasource's own SQL dialect: node-sql-parser's default
// grammar is not PostgreSQL and rejects valid generated SQL such as
// `ORDER BY x DESC NULLS LAST` or `::` casts, which would otherwise fail the
// whole chat turn before execution. Statements the dialect parser does not
// model (EXPLAIN / DESCRIBE) fall back to the default grammar.
//
// Known limitation: node-sql-parser is weaker than sqlglot on PG/CTE edge cases
// (see .zcode/notes/implementation-decisions.md risks) — the whitelist + the
// connector's read-only prefix cover the gap in practice.
import { Injectable } from '@nestjs/common';
import { tr } from '../common/i18n/translate';
import { Parser } from 'node-sql-parser';
import type { TableColumnAst } from 'node-sql-parser';
import { normalizeDatasourceType } from '../datasource/datasource-type';
import type { SqlGateId } from '../llm/sql-feedback';

/** Leading keywords that may begin a read-only statement. */
const READONLY_PREFIXES = new Set([
  'SELECT',
  'WITH',
  'SHOW',
  'EXPLAIN',
  'DESCRIBE',
  'PRAGMA',
]);

/** Statement types that mutate data or schema — rejected wherever they appear
 *  in the parsed tree (tableList recurses into CTEs and subqueries). */
const MUTATING_TYPES = new Set([
  'insert',
  'update',
  'delete',
  'alter',
  'drop',
  'truncate',
  'create',
  'rename',
  'replace',
  'merge',
  'call',
  'set',
  'lock',
  'grant',
  'revoke',
]);

/** MySQL executes the body of a `/*!` bang comment; node-sql-parser only
 *  sees a comment, so a table hidden there would never reach the whitelist. */
const EXECUTABLE_COMMENT_RE = /\/\*!/;

export interface SqlSafetyResult {
  ok: boolean;
  /** Every real (non-CTE) table referenced, in discovery order, deduped. */
  tables: string[];
  reason?: string;
  /** Registered gate (pipeline-gates id) that rejected the SQL — set on
   *  every `ok: false` result so the retry can name the exact checkpoint. */
  gate?: SqlGateId;
}

type CteAst = { name?: { value?: string }; with?: CteAst[] } & Record<
  string,
  unknown
>;

/** CTE names of a statement plus the subset whose own body reads a table of
 *  the same name — those are real tables, not virtual names. */
interface CteNames {
  names: Set<string>;
  selfRead: Set<string>;
}

/** node-sql-parser dialect per normalized datasource type. Excel sheets are
 *  imported into the app PostgreSQL DB, so their generated SQL is PG too. */
const PARSER_DIALECTS: Record<string, string> = {
  mysql: 'MySQL',
  postgresql: 'Postgresql',
  sqlite: 'Sqlite',
  excel: 'Postgresql',
};

@Injectable()
export class SqlSafetyService {
  private readonly parser = new Parser();

  /** Extract every referenced (non-CTE) table name from the SQL. Throws when
   *  the SQL can't be parsed — callers wrap in validate() for a soft result. */
  extractTableNames(sql: string, datasourceType?: string | null): string[] {
    const clean = this.stripFences(sql).trim();
    if (EXECUTABLE_COMMENT_RE.test(clean)) {
      throw new Error('executable comments (/*! ... */) are not allowed');
    }
    const { ast, tableList } = this.parseSql(clean, datasourceType);
    const ctes = this.collectCteNames(ast);
    const tables = new Set<string>();
    for (const entry of tableList) {
      const table = entry.split('::')[2];
      if (table && !this.isVirtualCte(entry, ctes)) tables.add(table);
    }
    return [...tables];
  }

  /** Read-only + statement-type + table-whitelist guard. Never throws — a
   *  parse failure or any DML/DDL anywhere yields { ok: false }.
   *  `allowedTables: null` skips only the whitelist (the read-only shape rules
   *  still apply) — for a datasource whose table metadata was never synced. */
  validate(
    sql: string,
    allowedTables: string[] | null = [],
    datasourceType?: string | null,
  ): SqlSafetyResult {
    const clean = this.stripFences(sql).trim();
    const prefixMatch = clean.match(/^\s*(\w+)/);
    const prefix = (prefixMatch?.[1] ?? '').toUpperCase();
    if (!READONLY_PREFIXES.has(prefix)) {
      return {
        ok: false,
        tables: [],
        gate: 'safety_read_only',
        reason: tr('chat.safety_read_only'),
      };
    }

    if (EXECUTABLE_COMMENT_RE.test(clean)) {
      return {
        ok: false,
        tables: [],
        gate: 'safety_forbidden_statement',
        reason: tr('chat.safety_executable_comment'),
      };
    }

    let parsed: TableColumnAst;
    try {
      parsed = this.parseSql(clean, datasourceType);
    } catch (e) {
      return {
        ok: false,
        tables: [],
        gate: 'safety_unparsable',
        reason: tr('chat.safety_unparsable', {
          error: e instanceof Error ? e.message : String(e),
        }),
      };
    }
    // Exactly one statement. The read-only prefix above only looked at the
    // first one, and the parser reports the other statements' types in upper
    // case (`DROP`), which a lower-case denylist alone would miss. The
    // PostgreSQL grammar returns a 1-item array for one statement ending in
    // `;` — that is still a single statement, not a batch.
    const statements = Array.isArray(parsed.ast) ? parsed.ast : [parsed.ast];
    if (statements.length !== 1) {
      return {
        ok: false,
        tables: [],
        gate: 'safety_single_statement',
        reason: tr('chat.safety_single_statement'),
      };
    }
    const statement = statements[0] as { into?: { type?: string } } | null;
    if (statement?.into?.type === 'into') {
      return {
        ok: false,
        tables: [],
        gate: 'safety_forbidden_statement',
        reason: tr('chat.safety_select_into'),
      };
    }

    const ctes = this.collectCteNames(parsed.ast);
    const enforceWhitelist = allowedTables != null;
    const allowed = new Set((allowedTables ?? []).map((t) => t.toLowerCase()));
    const tables: string[] = [];
    for (const entry of parsed.tableList) {
      const parts = entry.split('::');
      const type = parts[0];
      const table = parts[2];
      if (type && MUTATING_TYPES.has(type.toLowerCase())) {
        return {
          ok: false,
          tables,
          gate: 'safety_read_only',
          reason: tr('chat.safety_mutating_statement', {
            type: type.toUpperCase(),
          }),
        };
      }
      if (table && this.isVirtualCte(entry, ctes)) continue; // virtual CTE name
      if (table) tables.push(table);
      if (enforceWhitelist && table && !allowed.has(table.toLowerCase())) {
        return {
          ok: false,
          tables,
          gate: 'safety_table_whitelist',
          reason: tr('chat.safety_table_not_allowed', { table }),
        };
      }
    }
    return { ok: true, tables: [...new Set(tables)] };
  }

  /** Strip ```sql ... ``` markdown fences the LLM sometimes wraps around SQL. */
  private stripFences(sql: string): string {
    return sql
      .replace(/^\s*```[a-zA-Z]*\s*\n?/m, '')
      .replace(/\n?```\s*$/m, '')
      .trim();
  }

  /** Parse under the datasource's dialect, falling back to the default
   *  grammar when the dialect parser doesn't model the statement (e.g.
   *  EXPLAIN / DESCRIBE). One parse yields both the AST and table list. */
  private parseSql(
    sql: string,
    datasourceType?: string | null,
  ): TableColumnAst {
    const dialect = PARSER_DIALECTS[normalizeDatasourceType(datasourceType)];
    if (!dialect) return this.parser.parse(sql);
    try {
      return this.parser.parse(sql, { database: dialect });
    } catch (dialectError) {
      try {
        return this.parser.parse(sql);
      } catch {
        // Report the dialect parser's error — it is the relevant one for the
        // datasource the SQL was generated for.
        throw dialectError;
      }
    }
  }

  /** A reference is a CTE only when it is unqualified: `orders` is the CTE
   *  of `WITH orders AS (...)`, `public.orders` is always a real table (it
   *  must reach the whitelist and the row-permission lookup). node-sql-parser
   *  reports the schema as `null` for unqualified references. A CTE whose own
   *  body reads a table of the same name is NOT virtual: that body reference
   *  resolves to the physical table (a non-recursive CTE does not see
   *  itself), and treating the name as virtual everywhere hid the table from
   *  the whitelist AND the row/column permission gates. Fail closed: every
   *  reference to such a name is checked as the real table. */
  private isVirtualCte(entry: string, ctes: CteNames): boolean {
    const parts = entry.split('::');
    const three = parts.length >= 3;
    const schema = three ? parts[1] : 'null';
    const table = three ? parts[2] : parts[1];
    return (
      (schema == null || schema === 'null') &&
      ctes.names.has(table ?? '') &&
      !ctes.selfRead.has(table ?? '')
    );
  }

  /** Collect CTE names (WITH x AS (...)) so they can be excluded from the
   *  real-table whitelist check — they're virtual, defined by the query. */
  private collectCteNames(ast: unknown): CteNames {
    const stmts = Array.isArray(ast) ? ast : [ast];
    const ctes: CteNames = {
      names: new Set<string>(),
      selfRead: new Set<string>(),
    };
    for (const s of stmts) {
      const w = (s as CteAst | null)?.with;
      if (!Array.isArray(w)) continue;
      for (const cte of w) {
        const name = cte?.name?.value;
        if (typeof name !== 'string') continue;
        ctes.names.add(name);
        const body = new Set<string>();
        this.tablesInAst(cte?.stmt, body);
        if (body.has(name)) ctes.selfRead.add(name);
      }
    }
    return ctes;
  }

  /** Every table name referenced anywhere in an AST fragment (from/join
   *  entries carry the name as `table` — a string, or `{db, table}`). */
  private tablesInAst(node: unknown, into: Set<string>): void {
    if (Array.isArray(node)) {
      for (const child of node) this.tablesInAst(child, into);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    const table = record.table;
    if (typeof table === 'string') {
      into.add(table);
    } else if (table && typeof table === 'object') {
      const nested = (table as { table?: unknown }).table;
      if (typeof nested === 'string') into.add(nested);
    }
    for (const key of Object.keys(record)) {
      this.tablesInAst(record[key], into);
    }
  }
}
