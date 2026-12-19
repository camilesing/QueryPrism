// Excel datasource connector. Imported sheets live in the app database's
// `excel_store` schema (ExcelStoreService), so the actual SQL engine is
// same PostgreSQL implementation. This wrapper narrows introspection to the
// tables recorded in the datasource configuration — the schema itself is
// shared by every Excel datasource, and exposing all of it would leak other
// users' imported tables into recall/prompts.
//
// Statement scoping is a second line of defense behind SqlSafetyService (the
// execSql funnel): it FAILS CLOSED — a statement this parser cannot read, a
// reference to another schema, or a reference outside the configured sheets
// rejects the statement.
import { Parser } from 'node-sql-parser';
import type {
  ConnectionTestResult,
  DbConnector,
  FieldMeta,
  QueryResult,
  TableMeta,
} from './db-connector.interface';
import { PostgresConnector } from './postgres.connector';
import type { ConnectionConfig } from './db-connector.interface';
import { tr } from '../../common/i18n/translate';

const parser = new Parser();

/** `ONLY(table)` is a real table reference that node-sql-parser's tableList
 *  does not report — the shape is rejected instead of waved through. */
const ONLY_RE = /\bonly\s*\(/i;

type WithCte = { with?: Array<{ name?: { value?: string } }> };

function unparsable(): Error {
  return new Error(tr('datasource.excel_sql_unparsable'));
}

/** Extract the table references of a statement as `schema::table` entries
 *  (`table` alone when unqualified), from the parsed tree — never from a
 *  regex: comma joins, comments, quoted qualifiers and `FROM"public"."t"`
 *  all slipped past the old pattern, and `EXTRACT(x FROM col)` was read as
 *  a table. CTE names are dropped (they shadow nothing physical here), any
 *  non-read statement type, an `ONLY(` shape or an unparseable statement
 *  throws — the caller rejects the statement. */
export function extractTableRefs(sql: string): Set<string> {
  const clean = sql.trim();
  const refs = new Set<string>();
  if (clean === '') return refs;
  if (ONLY_RE.test(clean)) throw unparsable();
  let tableList: string[];
  let ast: unknown;
  try {
    const parsed = parser.parse(clean, { database: 'Postgresql' });
    tableList = parsed.tableList;
    ast = parsed.ast;
  } catch {
    throw unparsable();
  }
  const ctes = new Set<string>();
  for (const stmt of Array.isArray(ast)
    ? (ast as WithCte[])
    : [ast as WithCte]) {
    for (const cte of stmt?.with ?? []) {
      const name = cte?.name?.value;
      if (typeof name === 'string') ctes.add(name.toLowerCase());
    }
  }
  for (const entry of tableList) {
    const [type, schema, table] = entry.split('::');
    if (type && type.toLowerCase() !== 'select') throw unparsable();
    if (!table) continue;
    const unqualified = schema == null || schema === 'null';
    if (unqualified && ctes.has(table.toLowerCase())) continue;
    refs.add(unqualified ? table : `${schema}::${table}`);
  }
  return refs;
}

export class ExcelConnector implements DbConnector {
  private readonly inner: PostgresConnector;
  private readonly tableNames: string[];
  private readonly schema: string;

  constructor(cfg: ConnectionConfig, tableNames: string[]) {
    this.inner = new PostgresConnector(cfg);
    this.schema = (cfg.schema || 'excel_store').toLowerCase();
    this.tableNames = [...new Set(tableNames.filter(Boolean))];
  }

  /** The connector talks to the APP database (full app role) — a statement
   *  may only reference this datasource's imported sheets, and only through
   *  the store schema (a bare name resolves there, or to pg_catalog first —
   *  which is why the factory only ever hands over importer-generated names). */
  private assertTablesAllowed(sql: string): void {
    for (const ref of extractTableRefs(sql)) {
      const sep = ref.indexOf('::');
      const schema = sep < 0 ? '' : ref.slice(0, sep).toLowerCase();
      const table = sep < 0 ? ref : ref.slice(sep + 2);
      const inStore = schema === '' || schema === this.schema;
      if (!inStore || !this.tableNames.includes(table)) {
        throw new Error(tr('datasource.table_not_in_excel', { ref: table }));
      }
    }
  }

  /** Direct table access by name (metadata, samples): fail closed when the
   *  name is not one of the configured sheets — an empty allowlist allows
   *  nothing, it used to allow everything. */
  private assertTableAllowed(tableName: string): void {
    if (!this.tableNames.includes(tableName)) {
      throw new Error(tr('datasource.table_not_in_excel', { ref: tableName }));
    }
  }

  async getVersion(): Promise<string> {
    return this.inner.getVersion();
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const result = await this.inner.testConnection();
    return {
      ...result,
      message: result.success
        ? tr('datasource.excel_connected')
        : result.message,
    };
  }

  /** Excel datasources have no user-selectable schema. */
  getSchemas(): Promise<string[]> {
    return Promise.resolve([]);
  }

  getTables(): Promise<TableMeta[]> {
    // Never fall back to inner.getTables(): the shared excel_store schema
    // holds every workspace's sheets and listing it would leak them into
    // syncTable/recall. A datasource with no configured sheets has none.
    return Promise.resolve(
      this.tableNames.map((tableName) => ({
        tableName,
        tableComment: null,
      })),
    );
  }

  async getFields(tableName: string): Promise<FieldMeta[]> {
    this.assertTableAllowed(tableName);
    return this.inner.getFields(tableName);
  }

  async execSql(sql: string, limit?: number): Promise<QueryResult> {
    this.assertTablesAllowed(sql);
    return this.inner.execSql(sql, limit);
  }

  async getTableSampleData(tableName: string, limit = 3): Promise<unknown[][]> {
    this.assertTableAllowed(tableName);
    const ident = `"${tableName.replace(/"/g, '""')}"`;
    const result = await this.inner.execSql(
      `SELECT * FROM ${ident}`,
      Math.max(0, Math.floor(limit)),
    );
    return result.rows;
  }

  async sampleDistinct(
    tableName: string,
    fieldName: string,
    scanRows: number,
  ): Promise<unknown[]> {
    this.assertTableAllowed(tableName);
    return this.inner.sampleDistinct(tableName, fieldName, scanRows);
  }

  async close(): Promise<void> {
    await this.inner.close();
  }
}
