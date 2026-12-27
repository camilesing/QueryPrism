import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import ExcelJS from 'exceljs';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { ADMIN_UID } from '../auth/admin.guard';
import { DbConnectorFactory } from './db-connector/db-connector.factory';
import { ExcelStoreService } from './excel-store.service';
import { findBoundExcelSheet, isExcelTableName } from './excel-table-name';
import type {
  DatasourceMutateInput,
  FieldEditBody,
  TableEditBody,
  TableWithFields,
} from './datasource-types';
import type {
  ConnectionConfig,
  DbConnector,
} from './db-connector/db-connector.interface';
import {
  buildMSchema,
  diffRelationEdges,
  normalizeTableRelation,
  relationIdNamesOf,
  type MSchemaSemantics,
} from './m-schema.builder';
import { calcKeywordScore, rankTables } from './table-recall';
import {
  resolveEmbeddingConfig,
  type EmbeddingConfig,
} from '../common/config/embedding-config';
import { appendLimit } from './db-connector/limit-clause';
import { SqlSafetyService } from '../chat/sql-safety.service';
import { normalizeDatasourceType } from './datasource-type';
import { effectiveSqlHash, markTruncation } from '../quota/quota-policy';
import {
  applyTableSync,
  storedTables,
  syncFields,
  type TableSyncEntry,
} from './table-sync';
import { QueryCacheService } from '../quota/query-cache.service';
import { EmbeddingService } from '../embedding/embedding.service';
import { embedRowText } from '../embedding/embed-text';
import { VectorService } from '../vector/vector.service';
import {
  RequestContext,
  type CurrentUserInfo,
} from '../common/context/request-context';
import { tr } from '../common/i18n/translate';

@Injectable()
export class DatasourceService {
  private readonly logger = new Logger(DatasourceService.name);
  /** Stateless validator (read-only AST + checked-table whitelist). */
  private readonly sqlSafety = new SqlSafetyService();

  constructor(
    private prisma: PrismaService,
    private readonly connectorFactory: DbConnectorFactory,
    private readonly config: ConfigService,
    private readonly embedding: EmbeddingService,
    private readonly vector: VectorService,
    private readonly excelStore: ExcelStoreService,
    private readonly queryCache: QueryCacheService,
  ) {}

  async create(dto: DatasourceMutateInput) {
    const configuration = this.normalizeConfiguration(dto.configuration);
    if (normalizeDatasourceType(dto.type) === 'excel') {
      await this.assertExcelSheetsBindable(configuration);
    }
    // One datasource per name within a workspace: the list and the chat
    // datasource picker both render by name, so a second "reports" row made
    // the two indistinguishable.
    const duplicates = await this.prisma.datasource.count({
      where: { oid: this.currentOid(), name: dto.name },
    });
    if (duplicates > 0) {
      throw new BadRequestException(
        tr('datasource.name_exists', { name: dto.name }),
      );
    }
    const row = await this.prisma.datasource.create({
      data: {
        oid: this.currentOid(),
        name: dto.name,
        description: dto.description ?? null,
        type: dto.type,
        configuration,
      },
    });
    // Fire-and-forget: datasource embedding feeds the "select_datasource"
    // LLM step. Never block the create response on it.
    void this.embedDatasource(row.id, row.name, row.description).catch((e) =>
      this.logger.warn(
        `datasource #${row.id} embed failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
    // The create+choose flow sends `tables`; the legacy Phase 2 controller
    // never does, so this is a no-op for it.
    if (dto.tables && dto.tables.length > 0) {
      await this.syncTable(row.id, dto.tables);
    }
    return row;
  }

  /** Excel sheets of every workspace share one schema and a workspace admin
   *  supplies the names: only importer-generated, never another datasource's. */
  private async assertExcelSheetsBindable(
    configuration: string | object | null | undefined,
    excludeId?: number,
  ): Promise<void> {
    const names = this.connectorFactory.excelSheetNames(configuration);
    const invalid = names.find((name) => !isExcelTableName(name));
    if (invalid !== undefined) {
      throw new BadRequestException(
        tr('datasource.excel_sheet_invalid', { name: invalid }),
      );
    }
    const bound = await findBoundExcelSheet(
      this.prisma,
      (cfg) => this.connectorFactory.excelSheetNames(cfg),
      names,
      excludeId,
    );
    if (bound) {
      throw new BadRequestException(
        tr('datasource.excel_sheet_already_bound', bound),
      );
    }
  }

  /** Normalize a configuration value for storage. A STRING is stored verbatim
   *  (the frontend pre-encrypts it via crypto-js AES-128-ECB); a legacy OBJECT
   *  (the old Phase 2 controller) is encrypted here. null/undefined → null. */
  private normalizeConfiguration(
    cfg: string | object | null | undefined,
  ): string | null {
    if (cfg === null || cfg === undefined) return null;
    if (typeof cfg === 'string') return cfg;
    return this.connectorFactory.encryptConfiguration(cfg as ConnectionConfig);
  }

  /** Workspace datasources for the list page and the select_datasource step.
   *  Deliberately WITHOUT the tables→fields include: neither caller reads it
   *  (the list takes the counts from `_count`, the prompt only id/name/
   *  description) and it loaded every Table row with its embedding vector and
   *  every Field row of every datasource on a hot path. findOne keeps the deep
   *  include for the schema paths. */
  async findAll() {
    return this.prisma.datasource.findMany({
      where: { oid: this.currentOid() },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { tables: true, chats: true } } },
    });
  }

  async findOne(id: number) {
    const datasource = await this.prisma.datasource.findFirst({
      where: { id, oid: this.currentOid() },
      include: {
        tables: {
          include: {
            fields: true,
          },
        },
      },
    });

    if (!datasource) {
      throw new NotFoundException(tr('datasource.not_found', { id }));
    }

    return datasource;
  }

  async update(
    id: number,
    updateDatasourceDto: Partial<DatasourceMutateInput>,
  ) {
    const existing = await this.findOne(id);

    const data: {
      name?: string;
      description?: string | null;
      type?: string;
      configuration?: string | null;
      status?: string;
    } = {};

    if (updateDatasourceDto.name !== undefined)
      data.name = updateDatasourceDto.name;
    if (updateDatasourceDto.description !== undefined)
      data.description = updateDatasourceDto.description;
    if (updateDatasourceDto.type !== undefined)
      data.type = updateDatasourceDto.type;
    if (updateDatasourceDto.configuration !== undefined)
      data.configuration = this.normalizeConfiguration(
        updateDatasourceDto.configuration,
      );
    if (updateDatasourceDto.status !== undefined)
      data.status = updateDatasourceDto.status;
    if (
      data.configuration !== undefined &&
      normalizeDatasourceType(updateDatasourceDto.type ?? existing.type) ===
        'excel'
    ) {
      await this.assertExcelSheetsBindable(data.configuration, id);
    }

    const row = await this.prisma.datasource.update({ where: { id }, data });
    // M7: a rebind (configuration/type change) can serve different data under
    // identical SQL — invalidate the workspace's query cache.
    if (
      updateDatasourceDto.configuration !== undefined ||
      updateDatasourceDto.type !== undefined
    ) {
      await this.bumpCacheRevision(row.oid);
    }
    // Re-embed when the user-facing text (name/description) changed — those
    // are the only fields the select_datasource prompt matches against.
    if (
      updateDatasourceDto.name !== undefined ||
      updateDatasourceDto.description !== undefined
    ) {
      void this.embedDatasource(row.id, row.name, row.description).catch((e) =>
        this.logger.warn(
          `datasource #${row.id} embed failed: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }
    return row;
  }

  async remove(id: number) {
    const ds = await this.findOne(id);
    const sheets = ds.type === 'excel' ? this.excelSheetNames(ds) : [];
    // RegressionCase.datasourceId has no FK (case rows must survive chat/
    // datasource churn by design), so remove them explicitly in the same
    // transaction — otherwise every later run reports datasource_not_found.
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.regressionCase.deleteMany({
        where: { oid: ds.oid, datasourceId: id },
      });
      return tx.datasource.delete({ where: { id } });
    });
    await this.bumpCacheRevision(ds.oid);
    // Imported tables are dropped when an Excel datasource is deleted.
    // Done AFTER the row is gone (best effort): a failed drop leaves orphan
    // tables, never a live datasource pointing at dropped ones.
    if (sheets.length > 0) {
      await this.excelStore.dropTables(sheets);
    }
    return row;
  }

  /** Physical excel_store tables of an Excel datasource: the configured
   *  sheets plus every synced Table row, so an unreadable configuration
   *  (decrypt returns {}) still reclaims them. */
  private excelSheetNames(ds: {
    configuration: string | null;
    tables: { tableName: string }[];
  }): string[] {
    const cfg = this.connectorFactory.decryptConfiguration(ds.configuration);
    const raw = (cfg as Record<string, unknown>).sheets;
    const configured = Array.isArray(raw)
      ? raw
          .map((s) =>
            s && typeof s === 'object'
              ? (s as { tableName?: unknown }).tableName
              : null,
          )
          .filter((n): n is string => typeof n === 'string')
      : [];
    return [...new Set([...configured, ...ds.tables.map((t) => t.tableName)])];
  }

  /** GET /datasource/ws/:oid — datasources of a workspace the caller belongs
   *  to (the embedded-app config page uses this). */
  async findByOid(oid: number, user: CurrentUserInfo) {
    if (!Number.isInteger(oid) || oid <= 0) {
      throw new BadRequestException(tr('datasource.invalid_ws_id'));
    }
    let showConfig = user.id === ADMIN_UID;
    if (!showConfig) {
      const membership = await this.prisma.userWs.findUnique({
        where: { uid_oid: { uid: user.id, oid } },
      });
      if (!membership) {
        throw new ForbiddenException(tr('datasource.ws_access_denied'));
      }
      // The route guard checks admin rights in the caller's CURRENT
      // workspace. The (frontend-decryptable) connection config is only for
      // admins of the TARGET workspace — same rule as GET /datasource/list.
      showConfig = membership.weight !== 0;
    }
    const rows = await this.prisma.datasource.findMany({
      where: { oid },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { tables: true, chats: true } } },
    });
    return showConfig ? rows : rows.map((r) => ({ ...r, configuration: null }));
  }

  async testConnection(id: number) {
    const datasource = await this.loadForConnector(id);
    const result = await this.connectorFactory.withConnector(datasource, (c) =>
      c.testConnection(),
    );
    await this.setStatus(id, result.success ? 'active' : 'error');
    return result;
  }

  async getVersion(id: number) {
    const datasource = await this.loadForConnector(id);
    return this.connectorFactory.withConnector(datasource, (c) =>
      c.getVersion(),
    );
  }

  async syncTables(id: number) {
    const datasource = await this.loadForConnector(id);
    try {
      const result = await this.connectorFactory.withConnector(
        datasource,
        async (c) => {
          const tables = await c.getTables();
          // Read phase: the source plus the stored rows, no writes yet.
          const stored = await storedTables(this.prisma, id);
          const entries: TableSyncEntry[] = [];
          for (const table of tables) {
            entries.push({
              name: table.tableName,
              comment: table.tableComment,
              existing: stored.get(table.tableName),
              newCustomComment: null,
              fields: await c.getFields(table.tableName),
            });
          }
          const synced = await applyTableSync(
            this.prisma,
            id,
            entries,
            null,
            null,
          );
          // Table embedding feeds the "choose_table_schema" selection step.
          for (const s of synced) {
            void this.embedTable(s.tableId, s.name, s.comment).catch((e) =>
              this.logger.warn(
                `table #${s.tableId} embed failed: ${e instanceof Error ? e.message : String(e)}`,
              ),
            );
          }
          return {
            success: true,
            message: tr('datasource.schema_sync_success'),
            tableCount: tables.length,
          };
        },
      );
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new InternalServerErrorException(
        tr('datasource.sync_failed', { msg }),
      );
    } finally {
      // M7: a schema change can reshape `SELECT *` results under identical
      // SQL. Bump even when the connector throws after partially writing
      // table/field rows — the metadata did change.
      await this.bumpCacheRevision(datasource.oid);
    }
  }

  /** M7: query-cache invalidation for the workspace. AWAITED on purpose:
   *  these are cold paths (update/sync/remove) and a fire-and-forget write
   *  would land at an arbitrary later point. A failed bump only means
   *  entries live until their TTL — warn, never throw. */
  private async bumpCacheRevision(oid: number): Promise<void> {
    try {
      await this.queryCache.bumpRevision(oid);
    } catch (e) {
      this.logger.warn(
        `cache revision bump failed (oid=${oid}): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /** Preview N rows of a single table (columns + rows). */
  async previewTable(id: number, tableName: string, limit = 10) {
    const datasource = await this.loadForConnector(id);
    return this.connectorFactory.withConnector(datasource, async (c) => {
      const fields = await c.getFields(tableName);
      const rows = await c.getTableSampleData(tableName, limit);
      return {
        columns: fields.map((f) => f.fieldName),
        rows,
      };
    });
  }

  /** Execute a (validated, read-only) SQL statement against the datasource.
   *  MetaDataImprove M7: this is the single execution funnel every query
   *  (chat / dashboard / MCP / regression) goes through, so the query-cost
   *  guards live here — quota.max_rows caps rows (a caller's smaller limit
   *  wins, a larger is clamped), and with cache.enabled repeated
   *  effective SQL (appendLimit output — deterministic, so hashing it matches
   *  what the connector executes) is served from Postgres until TTL/revision
   *  invalidation.
   *
   *  The SQL is validated HERE for every caller, not only in the chat
   *  pipeline: the connectors check just the first keyword, and dashboard
   *  refresh, regression and `POST /datasource/execSql/:id` reach this funnel
   *  with SQL that was never seen by the chat validator. The rules are the
   *  chat ones — exactly one read-only statement (no DML in a CTE, no
   *  SELECT INTO) over the datasource's CHECKED tables only. For an Excel
   *  datasource the connector talks to the APP database, so this whitelist is
   *  also what keeps a comma-joined `public."User"` out of the query. */
  async execSql(id: number, sql: string, limit?: number) {
    const datasource = await this.loadForConnector(id);
    const tables = datasource.tables ?? [];
    // A datasource whose schema was never synced has no table metadata to
    // check against, so only the read-only shape rules apply to it. An Excel
    // datasource is never exempt: its connector talks to the APP database,
    // so only its own imported sheets may ever appear in a statement.
    const hasMetadata =
      tables.length > 0 || normalizeDatasourceType(datasource.type) === 'excel';
    const allowedTables = hasMetadata
      ? tables.filter((t) => t.checked).map((t) => t.tableName)
      : null;
    const safety = this.sqlSafety.validate(sql, allowedTables, datasource.type);
    if (!safety.ok) {
      throw new BadRequestException(
        safety.reason ?? tr('datasource.query_only'),
      );
    }
    const oid = this.currentOid();
    const cfg = await resolveEmbeddingConfig(this.prisma);
    const max = Math.min(limit ?? cfg.quotaMaxRows, cfg.quotaMaxRows);
    if (!cfg.cacheEnabled) {
      return markTruncation(
        await this.connectorFactory.withConnector(datasource, (c) =>
          c.execSql(sql, max),
        ),
        max,
      );
    }
    const finalSql = appendLimit(sql, max, datasource.type);
    const sqlHash = effectiveSqlHash(finalSql);
    const revision = await this.queryCache.currentRevision(oid);
    const hit = await this.queryCache.lookup(oid, id, sqlHash, revision);
    if (hit) return hit;
    const result = markTruncation(
      await this.connectorFactory.withConnector(datasource, (c) =>
        c.execSql(sql, max),
      ),
      max,
    );
    void this.queryCache.store(
      oid,
      id,
      sqlHash,
      finalSql,
      result,
      revision,
      cfg.cacheTtlSeconds,
    );
    return result;
  }

  /** Run `fn` against the datasource's live connection inside ONE connector
   *  session (workspace-scoped, Excel sheets restricted to this datasource).
   *  The dimension-enum collector batches its DISTINCT probes through here
   *  (MetaDataImprove M3.3) so a run opens the pool once, not per field. */
  async withConnection<T>(
    id: number,
    fn: (connector: DbConnector) => Promise<T>,
  ): Promise<T> {
    const datasource = await this.loadForConnector(id);
    return this.connectorFactory.withConnector(datasource, fn);
  }

  /** Build the M-Schema string (tables + FK graph) for the SQL prompt.
   *  When `tableIds` is provided, narrow to that subset first (the embedding
   *  pre-filter feeds this); `buildMSchema` still drops unchecked tables/fields
   *  on top. Undefined `tableIds` = all tables (current Phase 2 behavior).
   *  `semantics` (MetaDataImprove M2) injects curated meanings over comments.
   *  Row-id maps resolve the X6 cell ids the relation editor stores in
   *  tableRelation (M3.1). */
  async getMSchema(
    id: number,
    tableIds?: number[],
    semantics?: MSchemaSemantics,
  ) {
    const ds = await this.findOne(id);
    // every checked table is mapped so buildMSchema also sees the UNSTUFFED
    // prefix copies (table families, plan M7) of the tables it renders
    const mapped = ds.tables
      .filter((t) => t.checked)
      .map((t) => ({
        id: t.id,
        tableName: t.tableName,
        tableComment: t.tableComment,
        customComment: t.customComment,
        checked: t.checked,
        fields: t.fields.map((f) => ({
          fieldName: f.fieldName,
          fieldType: f.fieldType,
          fieldComment: f.fieldComment,
          customComment: f.customComment,
          isPrimaryKey: f.isPrimaryKey,
          fieldIndex: f.fieldIndex,
          checked: f.checked,
        })),
      }));
    return buildMSchema({
      datasourceName: ds.name,
      tables: tableIds ? mapped.filter((t) => tableIds.includes(t.id)) : mapped,
      allTables: mapped,
      tableRelation: ds.tableRelation,
      relationIdNames: relationIdNamesOf(ds.tables),
      semantics,
    });
  }

  /** Recall the most relevant tables for a question (the "embedding 选表"
   *  step) — keyword-fused ranking:
   *  α·vectorSimilarity + (1-α)·keywordScore over ALL checked tables, exact
   *  keyword hits (the question names the table) first, then explicit-mention
   *  retention + rank-fill. `keywords` (already extracted + semantic-alias-
   *  expanded) replaces both the vector query and the keyword source when
   *  present; without keywords (extraction returned nothing) the ranking is
   *  pure vector similarity (α=1) — retention still applies. Width comes from
   *  the task snapshot's `embedding.table_top_k` unless the caller passes
   *  `topK`.
   *
   *  Degradation: a vector embed/search failure only zeroes the vector
   *  scores (a vector outage must not drop candidates); when embedding or
   *  vector is entirely unavailable — or tableEnabled is off — returns [] so
   *  the caller falls back to getMSchema(id) (all checked tables). */
  async recallTables(
    datasourceId: number,
    question: string,
    opts?: {
      topK?: number;
      keywords?: string | null;
      config?: EmbeddingConfig;
      /** Lowercased names withheld from the rank fill unless named (plan M2). */
      excludeUnlessMentioned?: ReadonlySet<string>;
    },
  ): Promise<TableWithFields[]> {
    const q = question.trim();
    // Workspace guard before touching table rows: a caller-supplied foreign
    // datasource id must not leak its table/field names through recall.
    const owned = await this.prisma.datasource.findFirst({
      where: { id: datasourceId, oid: this.currentOid() },
      select: { id: true },
    });
    if (!owned) return [];
    if (!q || !this.embedding.available || !this.vector.available) return [];
    const cfg = opts?.config ?? (await resolveEmbeddingConfig(this.prisma));
    if (!cfg.tableEnabled) return [];
    const count = Math.max(1, Math.floor(opts?.topK ?? cfg.tableTopK));
    const keywords = (opts?.keywords ?? '').trim();

    try {
      const rows = await this.prisma.table.findMany({
        where: { datasourceId, checked: true },
        include: {
          fields: {
            select: {
              fieldName: true,
              fieldComment: true,
              customComment: true,
            },
          },
        },
      });
      if (rows.length === 0) return [];

      // vector similarity per table id (1 - cosine distance); failures zero
      // the vector layer only
      const simById = new Map<number, number>();
      try {
        const vec = await this.embedding.embed(keywords || q);
        const hits = await this.vector.search('table', vec, rows.length);
        for (const h of hits) {
          const id = Number(h.id);
          // hits are distance-ordered — keep the first (nearest) per id
          if (!simById.has(id)) simById.set(id, 1 - h.distance);
        }
      } catch (e) {
        this.logger.warn(
          `table vector search failed for datasource #${datasourceId}, vector scores zeroed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }

      const useKeywords = keywords.length > 0;
      const ranked = rankTables(
        rows.map((t) => ({
          row: t,
          id: t.id,
          tableName: t.tableName,
          comment: t.customComment || t.tableComment || '',
          vectorScore: simById.get(t.id) ?? 0,
          keywordScore: useKeywords
            ? calcKeywordScore(
                keywords,
                t.tableName,
                t.customComment || t.tableComment || '',
                t.fields,
              )
            : 0,
        })),
        q,
        // pure-vector pass = α 1 (fusion degenerates to the vector score)
        {
          alpha: useKeywords ? cfg.tableAlpha : 1,
          count,
          excludeUnlessMentioned: opts?.excludeUnlessMentioned,
        },
      );
      return ranked.map((r) => r.row);
    } catch (e) {
      this.logger.warn(
        `table recall failed for datasource #${datasourceId}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return [];
    }
  }

  /** Read the user-edited FK edge list for a datasource. */
  async getTableRelation(id: number) {
    const ds = await this.loadForConnector(id);
    return ds.tableRelation ?? [];
  }

  /** Replace the whole FK edge list (the relation editor saves atomically).
   *  MetaDataImprove M3 follow-up: each save appends an immutable snapshot in
   *  the same transaction (version + 1), so the graph is reviewable later.
   *  Runtime continues to read `Datasource.tableRelation` — the latest row. */
  async saveTableRelation(id: number, edges: unknown[]) {
    const oid = this.currentOid();
    const changedBy = RequestContext.getUserId() ?? null;
    const payload = (edges ?? []) as Prisma.InputJsonValue;
    return this.prisma.$transaction(async (tx) => {
      const owned = await tx.datasource.findFirst({
        where: { id, oid },
        select: { id: true },
      });
      if (!owned) {
        throw new NotFoundException(tr('datasource.not_found', { id }));
      }
      const updated = await tx.datasource.update({
        where: { id },
        data: {
          tableRelation: payload,
          relationVersion: { increment: 1 },
        },
        select: { relationVersion: true },
      });
      await tx.datasourceRelationVersion.create({
        data: {
          datasourceId: id,
          version: updated.relationVersion,
          snapshot: payload,
          changedBy,
        },
      });
      return { success: true, edges, version: updated.relationVersion };
    });
  }

  /** Append-only relation-graph history (newest first), paginated. Every save
   *  stores a FULL graph snapshot, so returning all of them grows with every
   *  save; the drawer loads one page at a time. */
  async getTableRelationVersions(id: number, currentPage = 1, pageSize = 20) {
    await this.loadForConnector(id);
    const page = Math.max(1, Math.floor(currentPage) || 1);
    const size = Math.min(100, Math.max(1, Math.floor(pageSize) || 20));
    const where = { datasourceId: id };
    const [data, totalCount] = await this.prisma.$transaction([
      this.prisma.datasourceRelationVersion.findMany({
        where,
        orderBy: { version: 'desc' },
        skip: (page - 1) * size,
        take: size,
        select: {
          id: true,
          version: true,
          snapshot: true,
          changedBy: true,
          note: true,
          createdAt: true,
        },
      }),
      this.prisma.datasourceRelationVersion.count({ where }),
    ]);
    return {
      data,
      current_page: page,
      page_size: size,
      total_count: totalCount,
    };
  }

  /** Restore one saved relation snapshot (MetaDataImprove M3 follow-up).
   *  Restore is a normal write with save's authority: a NEW version is
   *  appended and the old history rows stay untouched (no approval round,
   *  no in-place rewrite). The snapshot is written back verbatim so the
   *  editor returns to the exact canvas that was saved. */
  async restoreTableRelation(id: number, version: number) {
    const changedBy = RequestContext.getUserId() ?? null;
    return this.prisma.$transaction(async (tx) => {
      const owned = await tx.datasource.findFirst({
        where: { id, oid: this.currentOid() },
        select: { id: true },
      });
      if (!owned) {
        throw new NotFoundException(tr('datasource.not_found', { id }));
      }
      const snapshot = await tx.datasourceRelationVersion.findFirst({
        where: { datasourceId: id, version },
      });
      if (!snapshot) {
        throw new NotFoundException(
          tr('datasource.relation_version_not_found', { id, version }),
        );
      }
      const payload = snapshot.snapshot as Prisma.InputJsonValue;
      const updated = await tx.datasource.update({
        where: { id },
        data: {
          tableRelation: payload,
          relationVersion: { increment: 1 },
        },
        select: { relationVersion: true },
      });
      await tx.datasourceRelationVersion.create({
        data: {
          datasourceId: id,
          version: updated.relationVersion,
          snapshot: payload,
          changedBy,
          note: tr('datasource.relation_restore_note', { version }),
        },
      });
      return {
        success: true as const,
        version: updated.relationVersion,
        restoredFrom: version,
      };
    });
  }

  /** Semantic diff between two saved relation versions (default: the newest
   *  saved version, i.e. the graph the runtime currently reads). Both
   *  snapshots are normalized to FK edges with the CURRENT Table/Field rows,
   *  so node positioning changes never show up as a diff and edges whose
   *  endpoints were dropped since then are ignored. */
  async compareTableRelation(
    id: number,
    fromVersion: number,
    toVersion?: number,
  ) {
    await this.loadForConnector(id);
    // Newest version only — never load the whole history (each snapshot is a
    // full graph; a long-lived datasource can have many).
    const newest = await this.prisma.datasourceRelationVersion.findFirst({
      where: { datasourceId: id },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const target = toVersion ?? newest?.version;
    if (target === undefined) {
      throw new NotFoundException(
        tr('datasource.relation_version_not_found', {
          id,
          version: fromVersion,
        }),
      );
    }
    const versions = await this.prisma.datasourceRelationVersion.findMany({
      where: {
        datasourceId: id,
        version: { in: [...new Set([fromVersion, target])] },
      },
      select: { version: true, snapshot: true },
    });
    const fromRow = versions.find((v) => v.version === fromVersion);
    if (!fromRow) {
      throw new NotFoundException(
        tr('datasource.relation_version_not_found', {
          id,
          version: fromVersion,
        }),
      );
    }
    const toRow = versions.find((v) => v.version === target);
    if (!toRow) {
      throw new NotFoundException(
        tr('datasource.relation_version_not_found', {
          id,
          version: target,
        }),
      );
    }
    const tables = await this.prisma.table.findMany({
      where: { datasourceId: id },
      select: {
        id: true,
        tableName: true,
        fields: { select: { id: true, fieldName: true } },
      },
    });
    const names = relationIdNamesOf(tables);
    return {
      fromVersion,
      toVersion: toRow.version,
      ...diffRelationEdges(
        normalizeTableRelation(fromRow.snapshot, names),
        normalizeTableRelation(toRow.snapshot, names),
      ),
    };
  }

  // ─── action-style route service methods ────────────────────────────

  /** POST /datasource/check — test a config object (not yet persisted).
   *  Returns boolean; never throws (a bad config surfaces as false). */
  async checkByConf(dto: {
    type: string;
    configuration: string | null;
  }): Promise<boolean> {
    try {
      const result = await this.connectorFactory.withConnector(dto, (c) =>
        c.testConnection(),
      );
      return result.success;
    } catch {
      return false;
    }
  }

  /** GET /datasource/check/:id — test a stored datasource. Returns boolean;
   *  never throws (missing row / dead connection both surface as false). */
  async checkById(id: number): Promise<boolean> {
    try {
      const result = await this.testConnection(id);
      return result.success;
    } catch {
      return false;
    }
  }

  /** POST /datasource/getTablesByConf — live tables for a config object.
   *  Returns [{tableName, tableComment}] (camelCase; the connector's
   *  TableMeta already has this shape). */
  async getTablesByConf(dto: { type: string; configuration: string | null }) {
    return this.connectorFactory.withConnector(dto, (c) => c.getTables());
  }

  /** POST /datasource/getTables/:id — live tables for a stored datasource
   *  (legacy route; unused by the current frontend but kept for parity). */
  async getTables(id: number) {
    const ds = await this.loadForConnector(id);
    return this.connectorFactory.withConnector(ds, (c) => c.getTables());
  }

  /** POST /datasource/getFields/:id/:table_name — live fields for a table in
   *  a stored datasource. Returns [{fieldName, fieldType, fieldComment}]
   *  (camelCase). */
  async getFields(id: number, tableName: string) {
    const ds = await this.loadForConnector(id);
    return this.connectorFactory.withConnector(ds, (c) =>
      c.getFields(tableName),
    );
  }

  /** POST /datasource/getSchemaByConf — schema names for a config object.
   *  Engines without a schema layer (sqlite/mysql) return []. The frontend
   *  only renders the Schema selector for
   *  sqlServer/pg/oracle/dm/redshift/kingbase — of those only
   *  pg has a connector here. */
  async getSchemaByConf(dto: {
    type: string;
    configuration: string | null;
  }): Promise<string[]> {
    return this.connectorFactory.withConnector(dto, (c) => c.getSchemas());
  }

  /** POST /datasource/tableList/:id — persisted Table rows ordered by
   *  table_name. The controller maps to snake_case via toTableSnake. */
  async tableList(id: number) {
    await this.assertDatasourceOwned(id);
    return this.prisma.table.findMany({
      where: { datasourceId: id },
      orderBy: { tableName: 'asc' },
    });
  }

  /** POST /datasource/fieldList/:id (id = TABLE id) — persisted Field rows
   *  ordered by field_index, optionally filtered by field_name (case-insensitive
   *  substring match, PostgreSQL ILIKE). The controller maps to snake_case via
   *  toFieldSnake. */
  async fieldList(tableId: number, fieldName?: string) {
    const where: {
      tableId: number;
      table: { datasource: { oid: number } };
      fieldName?: Prisma.StringFilter;
    } = { tableId, table: { datasource: { oid: this.currentOid() } } };
    if (fieldName && fieldName.trim()) {
      where.fieldName = { contains: fieldName.trim(), mode: 'insensitive' };
    }
    return this.prisma.field.findMany({
      where,
      orderBy: { fieldIndex: 'asc' },
    });
  }

  /** POST /datasource/editTable — persist ONLY checked + custom_comment by
   *  id (table_name/table_comment are ignored). */
  async editTable(body: TableEditBody): Promise<void> {
    const data: { customComment?: string | null; checked?: boolean } = {};
    if (body.custom_comment !== undefined)
      data.customComment = body.custom_comment;
    if (body.checked !== undefined) data.checked = body.checked;
    // Resolve through the parent datasource so a foreign table id cannot be
    // edited by guessing it. The ownership read and the write share ONE
    // transaction: a concurrent delete can't turn the 404 into a P2025 500.
    const row = await this.prisma.$transaction(async (tx) => {
      const owned = await tx.table.findFirst({
        where: { id: body.id, datasource: { oid: this.currentOid() } },
        select: { id: true },
      });
      if (!owned) {
        throw new NotFoundException(
          tr('datasource.table_not_found', { id: body.id }),
        );
      }
      return tx.table.update({ where: { id: body.id }, data });
    });
    // custom_comment participates in the vector input (effective comment),
    // so an edit invalidates the cached vector — re-embed fire-and-forget.
    void this.embedTable(
      row.id,
      row.tableName,
      row.customComment || row.tableComment,
    ).catch((e) =>
      this.logger.warn(
        `table #${row.id} embed failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }

  /** POST /datasource/editField — persist ONLY checked + custom_comment by
   *  id (field_name/field_type are ignored). */
  async editField(body: FieldEditBody): Promise<void> {
    const data: { customComment?: string | null; checked?: boolean } = {};
    if (body.custom_comment !== undefined)
      data.customComment = body.custom_comment;
    if (body.checked !== undefined) data.checked = body.checked;
    await this.prisma.$transaction(async (tx) => {
      const owned = await tx.field.findFirst({
        where: {
          id: body.id,
          table: { datasource: { oid: this.currentOid() } },
        },
        select: { id: true },
      });
      if (!owned) {
        throw new NotFoundException(
          tr('datasource.field_not_found', { id: body.id }),
        );
      }
      await tx.field.update({ where: { id: body.id }, data });
    });
  }

  /** Reconcile persisted tables for a datasource against an incoming
   *  selection.
   *  For each {table_name, table_comment}: if a Table row exists, update
   *  ONLY tableComment (custom_comment/checked survive); else insert a new
   *  row with checked=true + customComment=table_comment. Re-sync fields per
   *  table from the source DB. Delete tables (and their fields) whose
   *  table_name is NOT in the incoming set. An empty incoming list clears
   *  all tables + fields for the datasource. */
  async syncTable(
    id: number,
    incoming: { table_name: string; table_comment?: string | null }[],
  ): Promise<void> {
    const ds = await this.loadForConnector(id);
    const incomingNames = new Set(incoming.map((t) => t.table_name));
    try {
      // Read phase (inside the connector, no writes): the live table list and
      // the field metadata of every selected table that still exists.
      const { entries, total } = await this.connectorFactory.withConnector(
        ds,
        async (c) => {
          const liveTables = await c.getTables();
          const liveNames = new Set(liveTables.map((t) => t.tableName));
          const stored = await storedTables(this.prisma, id);
          const plan: TableSyncEntry[] = [];
          for (const item of incoming) {
            if (!liveNames.has(item.table_name)) continue; // gone from source
            plan.push({
              name: item.table_name,
              comment: item.table_comment ?? null,
              existing: stored.get(item.table_name),
              newCustomComment: item.table_comment ?? null,
              fields: await c.getFields(item.table_name),
            });
          }
          return { entries: plan, total: liveTables.length };
        },
      );
      // Write phase: tables, fields, the unlisted removals and the
      // "selected/total" num badge commit together — a mid-way failure used
      // to leave half-synced metadata (tables rewritten, num stale,
      // deselected tables still checked).
      const unlisted: Prisma.TableWhereInput =
        incomingNames.size === 0
          ? { datasourceId: id }
          : { datasourceId: id, tableName: { notIn: [...incomingNames] } };
      const synced = await applyTableSync(
        this.prisma,
        id,
        entries,
        `${entries.length}/${total}`,
        unlisted,
      );
      for (const s of synced) {
        void this.embedTable(s.tableId, s.name, s.comment).catch((e) =>
          this.logger.warn(
            `table #${s.tableId} embed failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
      }
    } finally {
      // M7: chooseTables re-reads table/field structure in place; identical
      // SQL (notably `SELECT *`) must not keep serving the pre-sync shape.
      await this.bumpCacheRevision(ds.oid);
    }
  }

  /** POST /datasource/chooseTables/:id — check the connection first,
   *  then reconcile the persisted tables against the selection. */
  async chooseTables(
    id: number,
    incoming: { table_name: string; table_comment?: string | null }[],
  ): Promise<{ success: true }> {
    const ok = await this.checkById(id);
    if (!ok) {
      throw new InternalServerErrorException(
        tr('datasource.connection_failed'),
      );
    }
    await this.syncTable(id, incoming);
    return { success: true };
  }

  /** POST /datasource/previewData/:id (id = DS id) — sample rows projected to
   *  the table's checked fields. The request body's `fields` array is IGNORED;
   *  checked fields are loaded from the persisted Field rows for
   *  body.table.id. Returns {fields, data, sql};
   *  `sql` is empty (the frontend doesn't consume it). */
  async previewData(
    dsId: number,
    body: { table: { id: number }; fields?: unknown[] },
  ): Promise<{
    fields: string[];
    data: Record<string, unknown>[];
    sql: string;
  }> {
    const table = await this.prisma.table.findFirst({
      where: {
        id: body.table.id,
        datasource: { oid: this.currentOid() },
      },
    });
    if (!table) {
      throw new NotFoundException(
        tr('datasource.table_not_found', { id: body.table.id }),
      );
    }
    // 97d29a4d (IDOR): the body's table id must belong to the path's
    // datasource — otherwise a caller could read another datasource's table
    // sample rows through this connection.
    if (table.datasourceId !== dsId) {
      throw new BadRequestException(
        tr('datasource.table_not_in_ds', { tableId: table.id, dsId }),
      );
    }
    const persisted = await this.prisma.field.findMany({
      where: { tableId: table.id },
      orderBy: { fieldIndex: 'asc' },
    });
    const checkedNames = persisted
      .filter((f) => f.checked)
      .map((f) => f.fieldName);
    if (checkedNames.length === 0) {
      return { fields: [], data: [], sql: '' };
    }
    const ds = await this.loadForConnector(dsId);
    return this.connectorFactory.withConnector(ds, async (c) => {
      const rows = await c.getTableSampleData(table.tableName, 100);
      const liveFields = await c.getFields(table.tableName);
      const liveNames = liveFields.map((f) => f.fieldName);
      const rowObjects = rows.map((r) =>
        Object.fromEntries(
          liveNames.map((name, i) => [name, r[i]] as [string, unknown]),
        ),
      );
      const projectedData = rowObjects.map((row) =>
        Object.fromEntries(
          checkedNames.map((n) => [n, row[n]] as [string, unknown]),
        ),
      );
      return { fields: checkedNames, data: projectedData, sql: '' };
    });
  }

  /** POST /datasource/syncFields/:id (id = TABLE id) — re-fetch fields for
   *  one table from the source DB and merge. Throws if the table no longer
   *  exists in the source (a dropped column's semantic row is disabled too, SEM-STALE). */
  async syncFieldsByTableId(tableId: number): Promise<void> {
    const table = await this.prisma.table.findFirst({
      where: {
        id: tableId,
        datasource: { oid: this.currentOid() },
      },
    });
    if (!table) {
      throw new NotFoundException(
        tr('datasource.table_not_found', { id: tableId }),
      );
    }
    const ds = await this.loadForConnector(table.datasourceId);
    try {
      await this.connectorFactory.withConnector(ds, async (c) => {
        const liveTables = await c.getTables();
        const liveNames = new Set(liveTables.map((t) => t.tableName));
        if (!liveNames.has(table.tableName)) {
          throw new InternalServerErrorException(
            tr('datasource.source_table_gone', { name: table.tableName }),
          );
        }
        const fields = await c.getFields(table.tableName);
        // One transaction: field writes + dropped columns' semantic disables.
        await this.prisma.$transaction((tx) => syncFields(tx, table, fields));
      });
    } finally {
      // M7: field re-sync changes column metadata under identical SQL.
      await this.bumpCacheRevision(ds.oid);
    }
    void this.embedTable(
      table.id,
      table.tableName,
      table.customComment || table.tableComment,
    ).catch((e) =>
      this.logger.warn(
        `table #${table.id} embed failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }

  /** GET /datasource/exportDsSchema/:id — xlsx blob of the datasource schema.
   *  id=0 → template (sample workbook). Real id → one localized index sheet
   *  (sheet/table name/comment) + one sheet per table, using custom remarks. */
  async exportDsSchema(id: number): Promise<Buffer> {
    if (id === 0) {
      return this.buildDsSchemaTemplate();
    }
    await this.loadForConnector(id);
    const tables = await this.prisma.table.findMany({
      where: { datasourceId: id },
      orderBy: { tableName: 'asc' },
    });
    if (tables.length === 0) {
      throw new BadRequestException(tr('datasource.no_tables_to_export'));
    }
    const wb = new ExcelJS.Workbook();
    const indexSheet = wb.addWorksheet(tr('datasource.export_index_sheet'));
    indexSheet.columns = [
      { header: tr('datasource.col_sheet_name'), key: 'sheet', width: 20 },
      { header: tr('datasource.col_table_name'), key: 'name', width: 40 },
      { header: tr('datasource.col_table_comment'), key: 'comment', width: 30 },
    ];
    let i = 0;
    for (const t of tables) {
      const sheetName = `Sheet${i++}`;
      indexSheet.addRow({
        sheet: sheetName,
        name: t.tableName,
        comment: t.customComment ?? '',
      });
      const sheet = wb.addWorksheet(sheetName);
      sheet.columns = [
        { header: tr('datasource.col_field_name'), key: 'name', width: 30 },
        {
          header: tr('datasource.col_field_comment'),
          key: 'comment',
          width: 30,
        },
      ];
      const fields = await this.prisma.field.findMany({
        where: { tableId: t.id },
        orderBy: { fieldIndex: 'asc' },
      });
      for (const f of fields) {
        sheet.addRow({ name: f.fieldName, comment: f.customComment ?? '' });
      }
    }
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  private async buildDsSchemaTemplate(): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const index = wb.addWorksheet(tr('datasource.export_index_sheet'));
    index.columns = [
      { header: tr('datasource.col_sheet_name'), key: 'sheet', width: 20 },
      { header: tr('datasource.col_table_name'), key: 'name', width: 40 },
      { header: tr('datasource.col_table_comment'), key: 'comment', width: 30 },
    ];
    const sampleComment = tr('datasource.export_sample_comment');
    for (const n of [1, 2]) {
      const name = tr('datasource.export_sample_table', { n });
      index.addRow({ sheet: `Sheet${n}`, name, comment: sampleComment });
      const s = wb.addWorksheet(`Sheet${n}`);
      s.columns = [
        { header: tr('datasource.col_field_name'), key: 'name', width: 30 },
        {
          header: tr('datasource.col_field_comment'),
          key: 'comment',
          width: 30,
        },
      ];
      s.addRow({ name: 'id', comment: tr('datasource.export_sample_pk') });
    }
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  // Minimal row load for connection operations — avoids eagerly pulling every
  // table/field when all we need is { id, type, configuration }. Scoped to the
  // current workspace: a foreign id is indistinguishable from a missing one.
  private async loadForConnector(id: number) {
    const datasource = await this.prisma.datasource.findFirst({
      where: { id, oid: this.currentOid() },
      // execSql validates against the datasource's checked table names.
      include: { tables: { select: { tableName: true, checked: true } } },
    });
    if (!datasource) {
      throw new NotFoundException(tr('datasource.not_found', { id }));
    }
    return datasource;
  }

  /** Workspace id resolved from the request context (JwtAuthGuard writes the
   *  DB-authoritative User.oid there). */
  private currentOid(): number {
    const oid = RequestContext.getUser()?.oid;
    if (oid === undefined) {
      throw new UnauthorizedException(tr('common.ws_unresolved'));
    }
    return oid;
  }

  /** Cheap ownership check for endpoints whose child rows are looked up by
   *  their own id (tableList). */
  private async assertDatasourceOwned(id: number): Promise<void> {
    const owned = await this.prisma.datasource.findFirst({
      where: { id, oid: this.currentOid() },
      select: { id: true },
    });
    if (!owned) {
      throw new NotFoundException(tr('datasource.not_found', { id }));
    }
  }

  private async setStatus(id: number, status: string) {
    await this.prisma.datasource.update({ where: { id }, data: { status } });
  }

  /** Embed the datasource's name+description and upsert into the 'datasource'
   *  vector collection. Also persists the vector to the Prisma `embedding`
   *  Json column (source of truth, rebuildable). No-op when embedding is not
   *  configured — recall then falls back to name ILIKE matching. */
  private async embedDatasource(
    id: number,
    name: string,
    description: string | null,
  ): Promise<void> {
    if (!this.embedding.available) return;
    const text = embedRowText(name, description);
    if (!text.trim()) return;
    const vec = await this.embedding.embed(text);
    await this.prisma.datasource.update({
      where: { id },
      data: { embedding: vec },
    });
    if (this.vector.available) await this.vector.upsert('datasource', id, vec);
  }

  /** Embed a table's name + EFFECTIVE comment (custom wins — callers pass
   *  `customComment || tableComment`, matching recall's keyword scoring)
   *  into the 'table' vector collection. Same shape as embedDatasource;
   *  used by the choose_table_schema step. */
  private async embedTable(
    id: number,
    name: string,
    comment: string | null,
  ): Promise<void> {
    if (!this.embedding.available) return;
    const text = embedRowText(name, comment);
    if (!text.trim()) return;
    const vec = await this.embedding.embed(text);
    await this.prisma.table.update({
      where: { id },
      data: { embedding: vec },
    });
    if (this.vector.available) await this.vector.upsert('table', id, vec);
  }
}
