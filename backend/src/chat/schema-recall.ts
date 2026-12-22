// schema-recall — the chat pipeline's table-recall funnel (recallNarrowedSchema,
// moved here from chat.service.ts) and its junction (bridge) exclusion
// (semantic-layer dev plan M2).
//
// Why: a pure-FK table (order_items, enrollments) ranked into the recall top-k
// displaces a real entity table, spends tokens and can trip the clarify gate —
// while the join-bridge BFS (datasource/join-path.ts) would have stuffed it
// anyway when a question needs the join. So the pipeline withholds junctions
// from the recall rank FILL (an explicitly named one still stays — the
// exclusion is applied inside selectTables) and from the clarify candidate
// pool. The structural rule itself lives in join-path.ts `junctionTables` and
// is unit-tested there; this file only adapts a datasource row (the shape of
// DatasourceService.findOne) into that rule's inputs.
//
// Known limitations (next to the code that owns them):
// - Purely structural — derived from the graph the admin saved; a missing edge
//   hides a real junction (M1's suggestions are how the graph gets completed).
// - The degrade path (recall unavailable → tableIds undefined → every checked
//   table stuffed via getMSchema) still includes junctions; the M-Schema
//   labels them instead (`# 桥表（连接 A、B）`).
// - Only callers that pass `junctions` exclude them: the SQL-generation
//   recall of the main pipeline does; the result/chart-stage recall and the
//   guess-/recommended-question recalls do not.
// - The clarify OPTIONS may still list a junction the join-bridge BFS adds as
//   a hint between two pool candidates — that is the unchanged M3 behaviour.
import {
  resolveEmbeddingConfig,
  type EmbeddingConfig,
} from '../common/config/embedding-config';
import type { PrismaService } from '../database/prisma.service';
import type { DatasourceService } from '../datasource/datasource.service';
import { junctionTables } from '../datasource/join-path';
import {
  checkedFieldsOf,
  junctionOverrides,
  relationIdNamesOf,
  visibleEdges,
} from '../datasource/m-schema.builder';
import {
  explicitMentions,
  type TableRecallCandidate,
} from '../datasource/table-recall';

/** A datasource row as DatasourceService.findOne returns it — only what the
 *  junction derivation reads. */
export interface JunctionSource {
  tableRelation: unknown;
  tables: Array<{
    id: number;
    tableName: string;
    checked: boolean;
    fields: Array<{ id: number; fieldName: string; checked: boolean }>;
  }>;
}

/** Lowercased names of the datasource's junction (bridge) tables — lowercased
 *  because selectTables compares lowercased names. Edges are narrowed to the
 *  checked fields first (the same `visibleEdges` the M-Schema renders), so a
 *  table the schema could not label is not excluded from recall either. */
export function junctionRecallSet(ds: JunctionSource): ReadonlySet<string> {
  const names = relationIdNamesOf(ds.tables);
  const tables = ds.tables.filter((t) => t.checked);
  const edges = visibleEdges(tables, ds.tableRelation, names);
  return new Set(
    [
      ...junctionTables(
        edges,
        checkedFieldsOf(tables),
        junctionOverrides(ds.tableRelation, names),
      ),
    ].map((n) => n.toLowerCase()),
  );
}

/** The candidate pool without its unmentioned junction tables: a junction the
 *  question names — or whose comment it carries — stays, the rest go. */
export function withoutUnmentionedJunctions<T extends TableRecallCandidate>(
  pool: T[],
  question: string,
  junctions: ReadonlySet<string>,
): T[] {
  if (junctions.size === 0 || pool.length === 0) return pool;
  const explicit = explicitMentions(pool, question);
  return pool.filter((t) => {
    const name = (t.tableName || '').trim().toLowerCase();
    const comment = (t.comment || '').trim().toLowerCase();
    if (explicit.names.has(name)) return true;
    if (comment !== '' && explicit.comments.has(comment)) return true;
    return !junctions.has(name);
  });
}

/** recallTables → tableIds (undefined when recall is empty so getMSchema falls
 *  back to all checked tables). `opts.keywords` is the semantic-alias-expanded
 *  keyword string for the fusion ranking; `opts.config` is the task-start
 *  snapshot (resolved here when not supplied); `opts.junctions` is
 *  junctionRecallSet's output — withheld from the rank fill unless named. */
export async function recallNarrowedSchema(
  prisma: PrismaService,
  datasourceService: Pick<DatasourceService, 'recallTables'>,
  datasourceId: number,
  question: string,
  opts?: {
    keywords?: string | null;
    config?: EmbeddingConfig;
    junctions?: ReadonlySet<string>;
  },
): Promise<number[] | undefined> {
  const config = opts?.config ?? (await resolveEmbeddingConfig(prisma));
  const tables = await datasourceService.recallTables(datasourceId, question, {
    keywords: opts?.keywords ?? null,
    config,
    excludeUnlessMentioned: opts?.junctions,
  });
  return tables.length > 0 ? tables.map((t) => t.id) : undefined;
}
