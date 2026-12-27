// Table/field reconcile plan shared by the datasource sync paths (full sync,
// chooseTables, single-table field sync). Pure functions over a Prisma client.
// The WRITE phase runs in ONE interactive transaction (the table create or
// update decides the tableId its field writes use): tables, fields, the
// removal of unlisted tables (fields cascade) and the "selected/total" num
// badge commit together, so a mid-way failure never leaves half-synced
// metadata.
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../database/prisma.service';
import type { FieldMeta } from './db-connector/db-connector.interface';

/** One table of a reconcile plan: its live metadata plus the stored row. */
export interface TableSyncEntry {
  name: string;
  comment: string | null;
  existing: { id: number; customComment: string | null } | undefined;
  /** customComment for a NEW row (the choose flow seeds it with the comment). */
  newCustomComment: string | null;
  fields: FieldMeta[];
}

/** Stored table rows of a datasource by name (read once per sync). */
export async function storedTables(prisma: PrismaService, id: number) {
  const rows = await prisma.table.findMany({
    where: { datasourceId: id },
    select: { id: true, tableName: true, customComment: true },
  });
  return new Map(rows.map((t) => [t.tableName, t]));
}

/** Apply a table/field reconcile plan in ONE interactive transaction (the
 *  table create/update decides the tableId its field writes use): tables,
 *  their fields, the removal of unlisted tables (fields cascade) and the
 *  "selected/total" num badge. Returns what to embed afterwards — the
 *  embedding stays fire-and-forget, outside the transaction. */
export async function applyTableSync(
  prisma: PrismaService,
  id: number,
  entries: TableSyncEntry[],
  num: string | null,
  unlistedWhere: Prisma.TableWhereInput | null,
): Promise<Array<{ tableId: number; name: string; comment: string | null }>> {
  const synced: Array<{
    tableId: number;
    name: string;
    comment: string | null;
  }> = [];
  await prisma.$transaction(async (tx) => {
    for (const entry of entries) {
      // effective comment (custom wins) keeps the vector input aligned
      // with recall's keyword scoring
      let tableId: number;
      let effectiveComment: string | null;
      if (entry.existing) {
        await tx.table.update({
          where: { id: entry.existing.id },
          data: { tableComment: entry.comment },
        });
        tableId = entry.existing.id;
        effectiveComment = entry.existing.customComment || entry.comment;
      } else {
        const created = await tx.table.create({
          data: {
            datasourceId: id,
            tableName: entry.name,
            tableComment: entry.comment,
            customComment: entry.newCustomComment,
            checked: true,
          },
        });
        tableId = created.id;
        effectiveComment = entry.comment;
      }
      await syncFields(
        tx,
        { id: tableId, datasourceId: id, tableName: entry.name },
        entry.fields,
      );
      synced.push({ tableId, name: entry.name, comment: effectiveComment });
    }
    if (unlistedWhere) {
      // Field.tableId is onDelete: Cascade — no separate field delete.
      await tx.table.deleteMany({ where: unlistedWhere });
    }
    if (num !== null) {
      await tx.datasource.update({ where: { id }, data: { num } });
    }
  });
  return synced;
}

/** The table a field sync reconciles: its id for the Field rows, and
 *  (datasourceId, tableName) — FieldSemantic rows are keyed by those plus
 *  fieldName, not by Field.id. */
export interface FieldSyncTable {
  id: number;
  datasourceId: number;
  tableName: string;
}

// Non-destructive field sync: merge by fieldName so user-edited
// customComment / checked flags survive re-syncs. Dropped columns are
// removed (they no longer exist in the source) and their semantic rows
// disabled; new columns are appended.
export async function syncFields(
  tx: Prisma.TransactionClient,
  table: FieldSyncTable,
  fields: FieldMeta[],
) {
  const { id: tableId } = table;
  const existing = await tx.field.findMany({
    where: { tableId },
  });
  const existingByName = new Map(
    existing.map((f) => [f.fieldName, f] as const),
  );
  const incomingNames = new Set(fields.map((f) => f.fieldName));

  const stale = existing.filter((f) => !incomingNames.has(f.fieldName));
  if (stale.length > 0) {
    const staleNames = stale.map((f) => f.fieldName);
    await tx.field.deleteMany({
      where: { id: { in: stale.map((f) => f.id) } },
    });
    // SEM-STALE: the semantic row outlived its Field — it stayed enabled
    // and recall kept decorating a column that no longer exists. Disable
    // it in the same transaction (every scope; the row is per datasource).
    // Known limitation: no version snapshot is written for a sync-driven
    // disable, and re-adding the column does NOT re-enable the row.
    await tx.fieldSemantic.updateMany({
      where: {
        datasourceId: table.datasourceId,
        tableName: table.tableName,
        fieldName: { in: staleNames },
        enabled: true,
      },
      data: { enabled: false },
    });
  }

  for (const field of fields) {
    const current = existingByName.get(field.fieldName);
    if (current) {
      await tx.field.update({
        where: { id: current.id },
        data: {
          fieldType: field.fieldType,
          fieldComment: field.fieldComment,
          isPrimaryKey: field.isPrimaryKey,
          fieldIndex: field.fieldIndex,
        },
      });
    } else {
      await tx.field.create({
        data: {
          tableId,
          fieldName: field.fieldName,
          fieldType: field.fieldType,
          fieldComment: field.fieldComment,
          isPrimaryKey: field.isPrimaryKey,
          fieldIndex: field.fieldIndex,
        },
      });
    }
  }
}
