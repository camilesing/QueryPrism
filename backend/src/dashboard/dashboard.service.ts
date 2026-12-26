// DashboardService.
//
// Route semantics:
// - list_resource: filter by oid + createBy + optional nodeType; build tree
// - load_resource: full row + create_name/update_name via User lookup;
//   403 ownership check (createBy !== current user id)
// - create_resource/create_canvas: NO backend name-uniqueness check (frontend
//   gates via check_name — the client-side check is trusted). Sets createBy = uid.
// - update_resource/update_canvas: NO uniqueness check. Sets updateBy = uid.
//   Ownership 403 like load/delete/move (a canvas is private to its creator).
// - check_name (validate_name): opt-based uniqueness, returns boolean
// - delete_resource: ownership 403 + folder-not-empty guard (safety: refuse
//   to delete a non-empty folder)
// - move_resource: pid+level update for frontend drag-drop parity
//
// Per plan: `tree()`/`saveCanvas(id, dto)` signatures preserved. `tree()` is a
// thin wrapper over listResource(). saveCanvas stays (version-bump path) even
// though the new controller routes through updateCanvas instead.
//
// Design notes:
// - id is a NUMBER (autoincrement integer)
// - pid is number|null; normalizePid maps 'root'/'0'→null
// - canvas fields are stored as Prisma Json objects; the service
//   JSON.parses frontend strings on write, the mapper JSON.stringifies on read
// - folder-not-empty guard on delete (refuse to delete non-empty folders)
// - canvas_view_info is refreshed on load: each chart component's stored
//   datasource + SQL is re-executed; failures are recorded on the component
//   instead of failing the whole dashboard.
// - filters (dashboard-params.ts) travel as a JSON string like the canvas
//   fields, are validated on write and drive the `{{param}}` substitution of
//   every view SQL — on load (resolved defaults) and on query_views (the
//   page's filter values). load_resource / query_views also return the
//   resolved_params the server actually used, so the page shows them.
// - test_sql is the SQL editor's Run: client-written SQL, same funnel. Any
//   signed-in member of the workspace may use it (product decision): the
//   statement still passes the read-only + checked-tables validator and runs
//   only against datasources of the caller's workspace.
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, type CoreDashboard, type User } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { DatasourceService } from '../datasource/datasource.service';
import { toQueryPrismDataShape } from '../common/utils/queryprism-data-shape';
import { parseStrictInt } from '../common/utils/parse-int';
import { RequestContext } from '../common/context/request-context';
import { ADMIN_UID } from '../auth/admin.guard';
import { tr } from '../common/i18n/translate';
import {
  coerceFilters,
  normalizeFilters,
  resolveParamValues,
  substituteParams,
  type DashboardEnumOption,
  type DashboardFilter,
  type ParamValues,
} from './dashboard-params';

/** A dashboard node with its nested children (for the resource tree view). */
export type DashboardNode = CoreDashboard & { children: DashboardNode[] };

/** Full row + create_name/update_name (for load_resource) + the filter
 *  values the server resolved for this load (defaults when no params came). */
export type DashboardResourceRow = CoreDashboard & {
  createName: string | null;
  updateName: string | null;
  resolvedParams: ParamValues;
};

/** One refreshed view of query_views: what the page merges into its view info. */
export interface ViewQueryResult {
  status: 'success' | 'failed';
  message: string;
  data: { data: Record<string, unknown>[] };
}

/** query_views: the refreshed views by component id + the resolved values. */
export interface DashboardQueryResult {
  views: Record<string, ViewQueryResult>;
  params: ParamValues;
}

// --- Plain typed body interfaces (§101 — ValidationPipe passthrough) ---

/** Body for create_resource/create_canvas/update_resource/update_canvas. */
export interface DashboardMutateBody {
  id?: string | number;
  name: string;
  pid?: string | number | null;
  node_type?: string;
  type?: string;
  level?: number;
  opt?: string;
  component_data?: string; // JSON string (frontend JSON.stringify)
  canvas_style_data?: string;
  canvas_view_info?: string;
  filters?: unknown; // JSON string (or array) of DashboardFilter; absent = keep
  workspace_id?: string | number;
  org_id?: string | number;
}

/** Body for check_name (validate_name). */
export interface DashboardCheckNameBody {
  name: string;
  pid?: string | number | null;
  opt: string;
  id?: string | number;
}

/** Body for move_resource. */
export interface DashboardMoveBody {
  id?: string | number;
  pid?: string | number | null;
  name?: string;
  nodeType?: string;
  type?: string;
}

// --- Helpers ---

/** The filters a save sends (JSON string or array) validated, or undefined
 *  when absent so an update leaves the stored ones alone. */
function parseFilters(value: unknown): Prisma.InputJsonValue | undefined {
  if (value == null || value === '') return undefined;
  let raw: unknown = value;
  if (typeof value === 'string') {
    try {
      raw = JSON.parse(value);
    } catch {
      throw new BadRequestException(tr('dashboard.filters_invalid'));
    }
  }
  return normalizeFilters(raw) as unknown as Prisma.InputJsonValue;
}

/** The dashboard bodies are plain interfaces — no DTO reaches the global
 *  pipe — so `name` was never type-checked: an object went into the uniqueness
 *  lookup as a Prisma filter matching EVERY row (400 `name_exists` naming
 *  "[object Object]"), a missing one as the same filter, a number as a Prisma
 *  400 (FUZZ-01). Anything but a string is refused up front, with the message
 *  the DTO routes give. */
function requireName(name: unknown): string {
  if (typeof name !== 'string') {
    throw new BadRequestException(
      tr('validation.isString', { property: 'name' }),
    );
  }
  return name;
}

/** Map frontend pid ('root'/'0'/number/null) to QueryPrism Int? (null=root). */
function normalizePid(pid: unknown): number | null {
  if (pid == null || pid === '' || pid === 'root' || pid === '0') return null;
  const n = Number(pid);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Parse a frontend canvas JSON string to a Prisma.Json value.
 *  Returns undefined for null/empty (Prisma treats undefined as "don't set")
 *  so absent canvas fields don't overwrite existing ones on update.
 *
 *  DASHX-06 — a NON-EMPTY string that is not JSON is a 400 (it used to be
 *  dropped silently, so the save answered 200 and stored nothing), and the
 *  parsed value must have the shape the preview renders from:
 *  `components` = an array of objects each carrying a string `id` and
 *  `component` (SQPreview dispatches on `component`); `object` = a plain
 *  object (the canvas style, the per-component view info). Known limitation:
 *  layout (overlap, bounds) and the component-type registry stay the
 *  editor's — the server only guarantees a stored canvas is renderable. */
function parseCanvasJson(
  value: unknown,
  shape: 'components' | 'object',
): Prisma.InputJsonValue | undefined {
  if (value == null || value === '') return undefined;
  const invalid = () => new BadRequestException(tr('dashboard.canvas_invalid'));
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw invalid();
    }
  }
  if (shape === 'components') {
    if (
      !Array.isArray(parsed) ||
      !parsed.every(
        (c) =>
          isPlainRecord(c) &&
          typeof c.id === 'string' &&
          typeof c.component === 'string',
      )
    ) {
      throw invalid();
    }
  } else if (!isPlainRecord(parsed)) {
    throw invalid();
  }
  return parsed as Prisma.InputJsonValue;
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly datasourceService: DatasourceService,
  ) {}

  // --- list / tree (list_resource) ---------------------------------------

  /** list_resource: filter by oid + createBy + optional nodeType, build tree. */
  async listResource(nodeType?: string): Promise<DashboardNode[]> {
    const { oid, uid } = this.currentUser();
    // Review P1-3: rows created before the createBy column existed
    // (migration 20260726100000 added it nullable with no backfill) matched
    // NO uid — invisible to everyone, forever. Legacy NULL-createBy rows are
    // now visible to the workspace admin (uid 1); owned rows as before.
    const where: Prisma.CoreDashboardWhereInput = {
      oid,
      ...(uid === 1
        ? { OR: [{ createBy: uid }, { createBy: null }] }
        : { createBy: uid }),
    };
    if (nodeType) where.nodeType = nodeType;
    const rows = await this.prisma.coreDashboard.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
    return this.buildTree(rows);
  }

  /** tree() signature preserved per plan — thin wrapper over listResource(). */
  async tree(): Promise<DashboardNode[]> {
    return this.listResource();
  }

  // --- load (load_resource) ----------------------------------------------

  /** load_resource: full row + create_name/update_name via User lookup.
   *  403 when createBy !== current user id (ownership check). */
  async loadResource(
    id: number,
    params: ParamValues = {},
  ): Promise<DashboardResourceRow> {
    const { oid, uid } = this.currentUser();
    const row = await this.prisma.coreDashboard.findFirst({
      where: { id, oid },
    });
    if (!row)
      throw new NotFoundException(tr('dashboard.dashboard_not_found', { id }));
    if (!this.isOwned(row, uid)) {
      throw new ForbiddenException(tr('dashboard.not_owned'));
    }
    const [creator, updater] = await Promise.all([
      row.createBy != null
        ? this.prisma.user.findUnique({
            where: { id: row.createBy },
            select: { name: true, account: true },
          })
        : Promise.resolve(null),
      row.updateBy != null
        ? this.prisma.user.findUnique({
            where: { id: row.updateBy },
            select: { name: true, account: true },
          })
        : Promise.resolve(null),
    ]);
    const filters = coerceFilters(row.filters);
    const resolvedParams = resolveParamValues(filters, params);
    const canvasViewInfo = await this.injectCanvasData(
      row.canvasViewInfo,
      filters,
      resolvedParams,
    );
    return {
      ...row,
      canvasViewInfo,
      createName: creator?.name ?? creator?.account ?? null,
      updateName: updater?.name ?? updater?.account ?? null,
      resolvedParams,
    };
  }

  /** load_resource refresh: re-execute each chart component's stored SQL and
   *  inline the fresh rows into canvas_view_info. Failures are recorded on the
   *  component (status/message) instead of failing the whole dashboard load. */
  private async injectCanvasData(
    viewInfo: Prisma.JsonValue,
    filters: DashboardFilter[] = [],
    params: ParamValues = {},
  ): Promise<Prisma.JsonValue> {
    if (
      viewInfo == null ||
      typeof viewInfo !== 'object' ||
      Array.isArray(viewInfo)
    ) {
      return viewInfo;
    }
    const view = viewInfo as Record<string, unknown>;
    const charts = Object.values(view).filter(
      (item): item is Record<string, unknown> =>
        item != null && typeof item === 'object' && !Array.isArray(item),
    );
    // One business-DB round trip per chart: they are independent, so they run
    // concurrently (a dashboard with N charts used to cost N sequential
    // round trips on every load and on every public embed content read).
    // Per-chart success/failure assignment is unchanged.
    await Promise.all(
      charts.map(async (chart) => {
        const datasourceId = Number(chart.datasource);
        const sql = chart.sql;
        if (
          !Number.isInteger(datasourceId) ||
          typeof sql !== 'string' ||
          sql.trim() === ''
        ) {
          return;
        }
        try {
          // a bad / missing parameter is a per-component failure like a bad
          // statement: the other views still load
          const finalSql = substituteParams(sql, filters, params);
          const result = await this.datasourceService.execSql(
            datasourceId,
            finalSql,
          );
          const data =
            chart.data != null &&
            typeof chart.data === 'object' &&
            !Array.isArray(chart.data)
              ? (chart.data as Record<string, unknown>)
              : {};
          data.data = toQueryPrismDataShape(result).data;
          chart.data = data;
          chart.status = 'success';
          chart.message = '';
        } catch (e) {
          chart.status = 'failed';
          chart.message = e instanceof Error ? e.message : String(e);
        }
      }),
    );
    return view as unknown as Prisma.JsonValue;
  }

  /** Embedded read (DashboardEmbedService.content): the caller authorized
   *  an embed link of this oid, so there is no ownership check — the request
   *  context carries the link's run-as identity, under which
   *  injectCanvasData re-runs the stored SQL. Creator names are not looked
   *  up: the embed page shows the dashboard, not its owner. */
  async loadEmbedded(
    id: number,
    oid: number,
    params: ParamValues = {},
  ): Promise<CoreDashboard & { resolvedParams: ParamValues }> {
    const row = await this.embeddedRow(id, oid);
    const filters = coerceFilters(row.filters);
    const resolvedParams = resolveParamValues(filters, params);
    return {
      ...row,
      canvasViewInfo: await this.injectCanvasData(
        row.canvasViewInfo,
        filters,
        resolvedParams,
      ),
      resolvedParams,
    };
  }

  // --- query_views / test_sql / filter_options ----------------------------

  /** query_views (the page's filter refresh): re-run the stored SQL of the
   *  selected views with the filter values. Creator-only (403), like
   *  load_resource; nothing is persisted. */
  async queryViews(
    id: number,
    params: ParamValues = {},
    componentIds?: string[],
  ): Promise<DashboardQueryResult> {
    const { oid, uid } = this.currentUser();
    const row = await this.findOneOrFail(id, oid);
    this.assertOwned(row, uid);
    return this.runViews(row, params, componentIds);
  }

  /** Embed read (DashboardEmbedService.query): the caller authorized a link
   *  of this oid, so no ownership check — same shape as queryViews. */
  async queryEmbedded(
    id: number,
    oid: number,
    params: ParamValues = {},
    componentIds?: string[],
  ): Promise<DashboardQueryResult> {
    const row = await this.embeddedRow(id, oid);
    return this.runViews(row, params, componentIds);
  }

  /** test_sql (the SQL editor's Run): substitute, validate, execute against
   *  a datasource of the caller's workspace. Returns the frontend data shape
   *  plus the final SQL; a bad parameter is a 400 (the editor shows it). */
  async testSql(
    datasource: number,
    sql: string,
    filtersRaw?: unknown,
    params: ParamValues = {},
    limit?: number,
  ) {
    const finalSql = substituteParams(sql, coerceFilters(filtersRaw), params);
    const result = await this.datasourceService.execSql(
      datasource,
      finalSql,
      limit,
    );
    return toQueryPrismDataShape(result, finalSql);
  }

  /** filter_options: the options of one enum filter of a dashboard the caller
   *  owns (static list, or the stored option SQL executed). */
  async filterOptions(
    id: number,
    name: string,
  ): Promise<DashboardEnumOption[]> {
    const { oid, uid } = this.currentUser();
    const row = await this.findOneOrFail(id, oid);
    this.assertOwned(row, uid);
    return this.optionsOf(this.findFilter(row, name));
  }

  /** Embed read of the same options (DashboardEmbedService.filterOptions). */
  async filterOptionsEmbedded(
    id: number,
    oid: number,
    name: string,
  ): Promise<DashboardEnumOption[]> {
    const row = await this.embeddedRow(id, oid);
    return this.optionsOf(this.findFilter(row, name));
  }

  private async runViews(
    row: CoreDashboard,
    params: ParamValues,
    componentIds?: string[],
  ): Promise<DashboardQueryResult> {
    const filters = coerceFilters(row.filters);
    const resolvedParams = resolveParamValues(filters, params);
    const picked: Record<string, unknown> = {};
    const source = row.canvasViewInfo;
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      for (const [key, value] of Object.entries(source)) {
        if (componentIds && !componentIds.includes(key)) continue;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          // a deep copy: the stored canvas is never mutated in place
          picked[key] = JSON.parse(JSON.stringify(value));
        }
      }
    }
    const refreshed = (await this.injectCanvasData(
      picked as unknown as Prisma.JsonValue,
      filters,
      resolvedParams,
    )) as Record<string, Record<string, unknown>>;
    const views: Record<string, ViewQueryResult> = {};
    for (const [key, value] of Object.entries(refreshed)) {
      const hasSql =
        typeof value.sql === 'string' &&
        value.sql.trim() !== '' &&
        Number.isInteger(Number(value.datasource));
      if (!hasSql) continue;
      const data = (value.data as { data?: unknown } | undefined)?.data;
      views[key] = {
        status: value.status === 'failed' ? 'failed' : 'success',
        message: typeof value.message === 'string' ? value.message : '',
        data: {
          data: Array.isArray(data) ? (data as Record<string, unknown>[]) : [],
        },
      };
    }
    return { views, params: resolvedParams };
  }

  private findFilter(row: CoreDashboard, name: string): DashboardFilter {
    const filter = coerceFilters(row.filters).find((f) => f.name === name);
    if (!filter) {
      throw new BadRequestException(tr('dashboard.filter_not_found', { name }));
    }
    return filter;
  }

  /** Static options as stored; dynamic ones from the stored option SQL — the
   *  first column is the value, the second (if any) the label; blank and
   *  duplicate values are dropped. */
  private async optionsOf(
    filter: DashboardFilter,
  ): Promise<DashboardEnumOption[]> {
    if (filter.type !== 'enum') return [];
    if (filter.options && filter.options.length > 0) return filter.options;
    if (!filter.optionSql) return [];
    const result = await this.datasourceService.execSql(
      filter.optionSql.datasource,
      filter.optionSql.sql,
    );
    const { data } = toQueryPrismDataShape(result);
    // a cell becomes text only when it is a primitive (an object cell would
    // stringify to "[object Object]" and make a nonsense option)
    const toText = (v: unknown): string | null => {
      if (typeof v === 'string') return v;
      if (
        typeof v === 'number' ||
        typeof v === 'bigint' ||
        typeof v === 'boolean'
      ) {
        return String(v);
      }
      return null;
    };
    const out: DashboardEnumOption[] = [];
    const seen = new Set<string>();
    for (const record of data) {
      const keys = Object.keys(record);
      if (keys.length === 0) continue;
      const value = toText(record[keys[0]]);
      if (value == null || value === '') continue;
      if (seen.has(value)) continue;
      seen.add(value);
      const label = keys.length > 1 ? toText(record[keys[1]]) : null;
      out.push({ value, label: label ?? value });
    }
    return out;
  }

  private async embeddedRow(id: number, oid: number): Promise<CoreDashboard> {
    const row = await this.prisma.coreDashboard.findFirst({
      where: { id, oid },
    });
    if (!row) {
      throw new NotFoundException(tr('dashboard.dashboard_not_found', { id }));
    }
    return row;
  }

  // --- create (create_resource + create_canvas) --------------------------

  /** The rule `check_name` enforces for the form, applied on the write too
   *  (DASHX-04: a direct create_resource with a taken name used to be a 200):
   *  one row per (workspace, creator, name). 400 `dashboard.name_exists`. */
  private async assertNameAvailable(
    oid: number,
    uid: number,
    rawName: unknown,
    exceptId?: number,
  ): Promise<void> {
    const name = requireName(rawName);
    const clash = await this.prisma.coreDashboard.findFirst({
      where: {
        oid,
        createBy: uid,
        name,
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new BadRequestException(tr('dashboard.name_exists', { name }));
    }
  }

  /** create_resource: create folder (no canvas). Sets createBy = uid. */
  async createResource(dto: DashboardMutateBody): Promise<CoreDashboard> {
    const { oid, uid } = this.currentUser();
    const pid = normalizePid(dto.pid);
    const level = await this.deriveLevel(pid, oid);
    await this.assertNameAvailable(oid, uid, dto.name);
    return this.prisma.coreDashboard.create({
      data: {
        oid,
        name: dto.name,
        pid,
        nodeType: dto.node_type ?? 'leaf',
        type: dto.type ?? null,
        level,
        createBy: uid,
      },
    });
  }

  /** create_canvas: create leaf with canvas (JSON.parse strings). */
  async createCanvas(dto: DashboardMutateBody): Promise<CoreDashboard> {
    const { oid, uid } = this.currentUser();
    const pid = normalizePid(dto.pid);
    const level = await this.deriveLevel(pid, oid);
    await this.assertNameAvailable(oid, uid, dto.name);
    const data: Prisma.CoreDashboardCreateInput = {
      oid,
      name: dto.name,
      pid,
      nodeType: dto.node_type ?? 'leaf',
      type: dto.type ?? null,
      level,
      createBy: uid,
    };
    const componentData = parseCanvasJson(dto.component_data, 'components');
    if (componentData !== undefined) data.componentData = componentData;
    const canvasStyleData = parseCanvasJson(dto.canvas_style_data, 'object');
    if (canvasStyleData !== undefined) data.canvasStyleData = canvasStyleData;
    const canvasViewInfo = parseCanvasJson(dto.canvas_view_info, 'object');
    if (canvasViewInfo !== undefined) data.canvasViewInfo = canvasViewInfo;
    const filters = parseFilters(dto.filters);
    if (filters !== undefined) data.filters = filters;
    return this.prisma.coreDashboard.create({ data });
  }

  // --- update (update_resource + update_canvas) --------------------------

  /** update_resource: rename only. Sets updateBy = uid; the name must stay
   *  unique for the creator (self excluded). Creator-only (403), like every
   *  other route that reads or writes a row. */
  async updateResource(
    id: number,
    dto: DashboardMutateBody,
  ): Promise<CoreDashboard> {
    const { oid, uid } = this.currentUser();
    const existing = await this.findOneOrFail(id, oid);
    this.assertOwned(existing, uid);
    if (dto.name !== existing.name) {
      await this.assertNameAvailable(oid, uid, dto.name, id);
    }
    return this.prisma.coreDashboard.update({
      where: { id },
      data: {
        name: dto.name,
        updateBy: uid,
      },
    });
  }

  /** update_canvas: update name + canvas fields + updateBy. No version bump
   *  (distinct from saveCanvas, which bumps version). Creator-only (403); a
   *  rename must stay unique for the creator, self excluded — the same rule
   *  as update_resource (DASHX-04b: this path used to bypass it, so a direct
   *  update_canvas onto a taken name was a 200). */
  async updateCanvas(
    id: number,
    dto: DashboardMutateBody,
  ): Promise<CoreDashboard> {
    const { oid, uid } = this.currentUser();
    const existing = await this.findOneOrFail(id, oid);
    this.assertOwned(existing, uid);
    if (dto.name !== existing.name) {
      await this.assertNameAvailable(oid, uid, dto.name, id);
    }
    const data: Prisma.CoreDashboardUpdateInput = {
      name: dto.name,
      updateBy: uid,
    };
    const componentData = parseCanvasJson(dto.component_data, 'components');
    if (componentData !== undefined) data.componentData = componentData;
    const canvasStyleData = parseCanvasJson(dto.canvas_style_data, 'object');
    if (canvasStyleData !== undefined) data.canvasStyleData = canvasStyleData;
    const canvasViewInfo = parseCanvasJson(dto.canvas_view_info, 'object');
    if (canvasViewInfo !== undefined) data.canvasViewInfo = canvasViewInfo;
    const filters = parseFilters(dto.filters);
    if (filters !== undefined) data.filters = filters;
    return this.prisma.coreDashboard.update({ where: { id }, data });
  }

  // --- check_name (validate_name) ----------------------------------------

  /** validate_name: opt-based uniqueness, returns boolean (truthy=available).
   *  Logic: newLeaf/newFolder check (oid, createBy, name);
   *  updateLeaf/updateFolder/rename exclude self id. */
  async validateName(dto: DashboardCheckNameBody): Promise<boolean> {
    const { oid, uid } = this.currentUser();
    const opt = dto.opt;
    if (!opt) throw new BadRequestException(tr('dashboard.opt_required'));
    const updateOpts = ['updateLeaf', 'updateFolder', 'rename'];
    const createOpts = ['newLeaf', 'newFolder'];
    if (!updateOpts.includes(opt) && !createOpts.includes(opt)) {
      throw new BadRequestException(tr('dashboard.opt_invalid', { opt }));
    }
    const where: Prisma.CoreDashboardWhereInput = {
      oid,
      createBy: uid,
      name: requireName(dto.name),
    };
    if (updateOpts.includes(opt)) {
      if (dto.id == null || dto.id === '') {
        throw new BadRequestException(tr('dashboard.id_required_for_update'));
      }
      // P2-1: strict parse — Number('abc') is NaN, which Prisma rejects
      // with an opaque validation 500.
      const selfId = parseStrictInt(dto.id);
      if (selfId === null) {
        throw new BadRequestException(tr('common.id_must_be_int'));
      }
      where.id = { not: selfId };
    }
    const count = await this.prisma.coreDashboard.count({ where });
    return count === 0;
  }

  // --- delete (delete_resource) ------------------------------------------

  /** delete_resource: ownership 403 + folder-not-empty guard — non-empty
   *  folders are refused (safer than cascading the delete). */
  async remove(id: number): Promise<{ success: true }> {
    const { oid, uid } = this.currentUser();
    const existing = await this.findOneOrFail(id, oid);
    this.assertOwned(existing, uid);
    if (existing.nodeType === 'folder') {
      const childCount = await this.prisma.coreDashboard.count({
        where: { pid: id, oid },
      });
      if (childCount > 0) {
        throw new BadRequestException(tr('dashboard.delete_children_first'));
      }
    }
    // the dashboard and its embed links go in ONE transaction — a public
    // link must never outlive (or be orphaned by) its dashboard
    await this.prisma.$transaction([
      this.prisma.dashboardEmbed.deleteMany({
        where: { dashboardId: id, oid },
      }),
      this.prisma.coreDashboard.delete({ where: { id } }),
    ]);
    return { success: true };
  }

  // --- move (move_resource) ----------------------------------------------

  /** move_resource: update pid + level + updateBy for frontend drag-drop.
   *  Ownership 403. */
  async moveResource(
    id: number,
    pid: number | null,
  ): Promise<{ success: true }> {
    const { oid, uid } = this.currentUser();
    const existing = await this.findOneOrFail(id, oid);
    this.assertOwned(existing, uid);
    if (pid === id) {
      throw new BadRequestException(tr('dashboard.move_into_self'));
    }
    if (pid !== null) {
      // The target must be one of the caller's folders, and must not be the
      // node itself or one of its descendants: a cycle drops the subtree out
      // of the tree (buildTree never reaches it) with no UI way back.
      const parent = await this.findOneOrFail(pid, oid);
      this.assertOwned(parent, uid);
      if (parent.nodeType !== 'folder') {
        throw new BadRequestException(tr('dashboard.move_into_non_folder'));
      }
      let cursor = parent;
      for (let guard = 0; cursor.pid != null && guard < 100; guard++) {
        if (cursor.pid === id) {
          throw new BadRequestException(tr('dashboard.move_into_descendant'));
        }
        cursor = await this.findOneOrFail(cursor.pid, oid);
      }
    }
    const level = await this.deriveLevel(pid, oid);
    await this.prisma.coreDashboard.update({
      where: { id },
      data: { pid, level, updateBy: uid },
    });
    return { success: true };
  }

  // --- saveCanvas (signature preserved per plan; version-bump path) -----

  /** saveCanvas: 4 canvas fields + version bump. Preserved per plan even
   *  though new controller routes through updateCanvas instead. */
  async saveCanvas(
    id: number,
    dto: {
      canvasStyleData?: unknown;
      componentData?: unknown;
      canvasViewInfo?: unknown;
      mobileLayout?: unknown;
    },
  ): Promise<CoreDashboard> {
    const { oid, uid } = this.currentUser();
    const existing = await this.findOneOrFail(id, oid);
    this.assertOwned(existing, uid);
    return this.prisma.coreDashboard.update({
      where: { id },
      data: {
        canvasStyleData: dto.canvasStyleData as Prisma.InputJsonValue,
        componentData: dto.componentData as Prisma.InputJsonValue,
        canvasViewInfo: dto.canvasViewInfo as Prisma.InputJsonValue,
        mobileLayout: dto.mobileLayout as Prisma.InputJsonValue,
        version: { increment: 1 },
      },
    });
  }

  // --- helpers -----------------------------------------------------------

  /** A dashboard row is private to the user who created it. Legacy rows that
   *  predate `createBy` (NULL) belong to the system admin — the only user
   *  listResource shows them to (P1-3). */
  private isOwned(row: Pick<CoreDashboard, 'createBy'>, uid: number): boolean {
    return row.createBy === uid || (row.createBy == null && uid === ADMIN_UID);
  }

  private assertOwned(
    row: Pick<CoreDashboard, 'id' | 'createBy'>,
    uid: number,
  ): void {
    if (!this.isOwned(row, uid)) {
      throw new ForbiddenException(tr('dashboard.not_owned'));
    }
  }

  private currentUser(): { oid: number; uid: number } {
    const user = RequestContext.getUser();
    if (!user) throw new UnauthorizedException(tr('common.user_unresolved'));
    if (user.oid === undefined) {
      throw new UnauthorizedException(tr('common.ws_unresolved'));
    }
    return { oid: user.oid, uid: user.id };
  }

  private async findOneOrFail(id: number, oid: number): Promise<CoreDashboard> {
    const row = await this.prisma.coreDashboard.findFirst({
      where: { id, oid },
    });
    if (!row)
      throw new NotFoundException(tr('dashboard.dashboard_not_found', { id }));
    return row;
  }

  private async deriveLevel(pid: number | null, oid: number): Promise<number> {
    if (pid === null) return 0;
    const parent = await this.prisma.coreDashboard.findFirst({
      where: { id: pid, oid },
    });
    if (!parent)
      throw new NotFoundException(
        tr('dashboard.parent_not_found', { id: pid }),
      );
    return parent.level + 1;
  }

  private buildTree(rows: CoreDashboard[]): DashboardNode[] {
    const byId = new Map<number, DashboardNode>();
    rows.forEach((r) => byId.set(r.id, { ...r, children: [] }));
    const roots: DashboardNode[] = [];
    for (const node of byId.values()) {
      if (node.pid == null) {
        roots.push(node);
      } else {
        const parent = byId.get(node.pid);
        if (parent) parent.children.push(node);
        else roots.push(node); // orphan (parent deleted) → surface as root
      }
    }
    return roots;
  }
}

// Re-export User type for spec imports (avoid `@prisma/client` default import).
export type { User };
