// Sheet table names as ExcelStoreService.tableName() generates them:
// `excel_` + the sanitized sheet name + `_` + 10 hex chars (randomBytes(5)).
//
// An Excel datasource is scoped ONLY by the sheet names in its configuration,
// and that configuration is user-supplied (a workspace admin sends it on
// create/update). Every layer that turns a configuration into queryable tables
// therefore accepts generated names only — a pg_catalog relation or an app
// table can never become an "imported sheet". See DbConnectorFactory (what the
// connector may reference), ExcelConnector (statement scoping) and
// DatasourceService (one sheet, one datasource — findBoundExcelSheet below).
//
// Known limitation: a sheet that was imported but never bound to a datasource
// is an orphan nobody owns; its unguessable name (10 hex chars) is its only
// guard. A per-workspace schema or an import-ownership table would close that.
import type { PrismaService } from '../database/prisma.service';

export const EXCEL_TABLE_NAME_RE = /^excel_[\p{L}\p{N}_]+_[0-9a-f]{10}$/u;

export function isExcelTableName(name: unknown): name is string {
  return typeof name === 'string' && EXCEL_TABLE_NAME_RE.test(name);
}

/** `id` doubles as the i18n placeholder of datasource.excel_sheet_already_bound. */
export type BoundExcelSheet = { name: string; id: number };

/** The first of `names` already bound to an Excel datasource other than
 *  `excludeId`. Ownership is derived from the other datasources' stored
 *  configuration (decrypted by `sheetNamesOf`), so it holds even for a
 *  datasource whose table metadata was never synced. */
export async function findBoundExcelSheet(
  prisma: PrismaService,
  sheetNamesOf: (configuration: string | null) => string[],
  names: string[],
  excludeId?: number,
): Promise<BoundExcelSheet | null> {
  if (names.length === 0) return null;
  const others = await prisma.datasource.findMany({
    where: {
      type: { equals: 'excel', mode: 'insensitive' },
      ...(excludeId === undefined ? {} : { id: { not: excludeId } }),
    },
    select: { id: true, configuration: true },
  });
  const owners = new Map<string, number>();
  for (const other of others) {
    for (const name of sheetNamesOf(other.configuration)) {
      owners.set(name, other.id);
    }
  }
  const name = names.find((candidate) => owners.has(candidate));
  return name === undefined ? null : { name, id: owners.get(name)! };
}
