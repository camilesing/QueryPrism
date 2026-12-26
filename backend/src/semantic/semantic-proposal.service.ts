// semantic-proposal.service — on-demand field-role / enum / metric suggestions
// for one table, plus the governed batch accept.
//
// Sampling: at most `semantic.proposal_sample_rows` rows through the existing
// connector path (no LLM call). Enum domains are probed with the existing
// DISTINCT scan and only marked complete when the whole table was scanned.
//
// Accepting never bypasses governance: every accepted item goes through
// SemanticService.upsert / MetricService.upsert, which write directly when the
// caller holds the target layer and otherwise create a SemanticChangeRequest.
// Items are independent — one failing item does not roll the others back.
//
// Known limitations (next to the code that owns them):
// - A role / enum suggestion needs a non-empty meaning (the semantic layer's
//   own contract). It defaults to the column comment, which the response ships
//   as `comment` so the panel pre-fills it; without a comment the admin has to
//   type one — the panel keeps such a row untickable until then, and accept()
//   still fails that item per item when a blank meaning reaches it.
// - The heuristic never reads column names, so a code stored as a number still
//   gets the numeric treatment — the confidence is the only signal for that.
// - Suggestions are not persisted: "ignore" is simply not accepting them.
// - `empty` (plan M3): COUNT(col) is a full scan on an unindexed table — the
//   connector's statement timeout is the only guard; a failed or timed-out
//   statement yields no empty suggestions for that chunk, never an error.
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { AtomicAggregation } from './semantic-proposal';
import { resolveEmbeddingConfig } from '../common/config/embedding-config';
import { RequestContext } from '../common/context/request-context';
import type { SemanticProposalItemDto } from '../common/dtos/semantic.dto';
import { tr } from '../common/i18n/translate';
import { PrismaService } from '../database/prisma.service';
import { DatasourceService } from '../datasource/datasource.service';
import { normalizeDatasourceType } from '../datasource/datasource-type';
import type { QuoteStyle } from '../datasource/sql-quote';
import { MetricService } from './metric.service';
import {
  EMPTY_COUNT_CHUNK,
  allNullFields,
  buildEmptyCountSql,
  chunkOf,
  emptySuggestion,
  metricCode,
  profileColumns,
  suggestForField,
  type FieldSuggestion,
} from './semantic-proposal';
import { SemanticService } from './semantic.service';

export interface ProposalSuggestion extends Omit<
  FieldSuggestion,
  'reason_params'
> {
  /** Localized reason shown to the admin. */
  reason: string;
  /** Column comment from the synced metadata — the meaning accept() falls
   *  back to. Shipped so the panel pre-fills (and the admin may edit) it
   *  instead of hiding the fallback; null when the column has no comment. */
  comment: string | null;
}

export interface ProposalResult {
  datasource_id: number;
  table_name: string;
  sampled_rows: number;
  suggestions: ProposalSuggestion[];
}

interface AcceptBase {
  datasource_id: number;
  table_name: string;
  field_name: string;
  kind: SemanticProposalItemDto['kind'];
}

export interface ProposalAcceptOutcome extends AcceptBase {
  /** false → a change request was filed instead of a direct write. */
  applied: boolean;
  id?: number;
  request_id?: number;
}

export interface ProposalAcceptFailure extends AcceptBase {
  error: string;
}

export interface ProposalAcceptResult {
  accepted: ProposalAcceptOutcome[];
  failed: ProposalAcceptFailure[];
}

/** Text of a sampled dimension value. null/undefined are NOT values: the
 *  old String(null) turned a NULL cell into the enum member "null". */
function valueText(v: unknown): string {
  if (v === null || v === undefined) return '';
  const value: unknown = v;
  const text =
    typeof value === 'object' && value !== null
      ? JSON.stringify(value)
      : String(value);
  return text.trim();
}

@Injectable()
export class SemanticProposalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly datasourceService: DatasourceService,
    private readonly semanticService: SemanticService,
    private readonly metricService: MetricService,
  ) {}

  async propose(
    datasourceId: number,
    tableName: string,
  ): Promise<ProposalResult> {
    const oid = RequestContext.getUser()?.oid;
    if (oid === undefined) {
      throw new UnauthorizedException(tr('semantic.no_context_user'));
    }
    const cfg = await resolveEmbeddingConfig(this.prisma);
    const ds = await this.datasourceService.findOne(datasourceId);
    const table = (ds.tables ?? []).find((t) => t.tableName === tableName);
    if (!table) {
      throw new NotFoundException(
        tr('semantic.table_not_in_datasource', { name: tableName }),
      );
    }
    const fields = table.fields ?? [];
    const fieldTypes: Record<string, string> = {};
    for (const f of fields) fieldTypes[f.fieldName] = f.fieldType ?? '';
    // The meaning fallback of accept() (columnComment) — shipped with each
    // suggestion so the panel shows it instead of hiding it.
    const comments = new Map<string, string>();
    for (const f of fields) {
      if (f.fieldComment) comments.set(f.fieldName, f.fieldComment);
    }
    const primaryKeys = fields
      .filter((f) => f.isPrimaryKey)
      .map((f) => f.fieldName);

    // The connector returns row arrays only; column order is the table's
    // field metadata, the same assumption the M-Schema sample makes.
    const columns = fields.map((f) => f.fieldName);
    if (columns.length === 0) {
      throw new BadRequestException(
        tr('semantic.suggest_no_fields', { name: tableName }),
      );
    }
    const rows = await this.datasourceService.withConnection(
      datasourceId,
      (c) => c.getTableSampleData(tableName, cfg.semanticProposalSampleRows),
    );
    const profiles = profileColumns(columns, rows, {
      fieldTypes,
      primaryKeys,
    });
    const opts = { enumMaxValues: cfg.semanticEnumMaxValues };

    // Already-curated columns are not proposed again (any layer, any owner).
    const [existing, metrics] = await Promise.all([
      this.prisma.fieldSemantic.findMany({
        where: { oid, datasourceId, tableName },
        select: { fieldName: true, role: true, enumValues: true },
      }),
      this.prisma.metricDef.findMany({
        where: { oid, kind: 'atomic' },
        select: { definition: true },
      }),
    ]);
    const roleDone = new Set(
      existing.filter((r) => r.role).map((r) => r.fieldName),
    );
    const enumDone = new Set(
      existing
        .filter((r) => Array.isArray(r.enumValues) && r.enumValues.length > 0)
        .map((r) => r.fieldName),
    );
    const metricDone = new Set(
      metrics.map((m) => {
        const d = (m.definition ?? {}) as {
          table_name?: unknown;
          field_name?: unknown;
        };
        return `${String(d.table_name)}.${String(d.field_name)}`;
      }),
    );

    const suggestions: FieldSuggestion[] = [];
    for (const p of profiles) {
      for (const s of suggestForField(p, opts)) {
        if (s.kind === 'role' && roleDone.has(p.field)) continue;
        if (s.kind === 'enum' && enumDone.has(p.field)) continue;
        if (s.kind === 'metric' && metricDone.has(`${tableName}.${p.field}`)) {
          continue;
        }
        suggestions.push(s);
      }
    }

    // All-null columns (semantic-layer plan M3): a column NULL in every
    // sampled row is counted over the WHOLE table before the admin is told
    // so — one COUNT statement per chunk, at most EMPTY_COUNT_MAX_COLUMNS
    // columns per table per run. A confirmed 0 becomes an `empty` suggestion
    // the UI shows without an accept button (the accept DTO rejects the kind
    // by design: the fix is unchecking the column, not a semantic row).
    const allNull = allNullFields(profiles);
    if (allNull.length > 0) {
      const style: QuoteStyle =
        normalizeDatasourceType(ds.type) === 'mysql' ? 'mysql' : 'ansi';
      await this.datasourceService.withConnection(datasourceId, async (c) => {
        for (const chunk of chunkOf(allNull, EMPTY_COUNT_CHUNK)) {
          try {
            const res = await c.execSql(
              buildEmptyCountSql(tableName, chunk, style),
            );
            const row: unknown[] = res.rows[0] ?? [];
            chunk.forEach((field, i) => {
              const n = row[i];
              if (n !== null && n !== undefined && Number(n) === 0) {
                suggestions.push(emptySuggestion(field));
              }
            });
          } catch {
            // timeout / unsupported statement → nothing is claimed
          }
        }
      });
    }

    // Enum domains: probe the real table with the same DISTINCT scan the enum
    // collection uses. A column with more distinct values than the enum cap is
    // not low-cardinality — its enum suggestion is dropped (the role one stays).
    const enumSuggestions = suggestions.filter((s) => s.kind === 'enum');
    if (enumSuggestions.length > 0) {
      await this.datasourceService.withConnection(datasourceId, async (c) => {
        for (const s of enumSuggestions) {
          try {
            const distinct = await c.sampleDistinct(
              tableName,
              s.field,
              cfg.semanticEnumScanRows,
            );
            const values = [
              ...new Set(distinct.map(valueText).filter((v) => v !== '')),
            ];
            if (values.length <= cfg.semanticEnumMaxValues) {
              s.enum_values = values;
            }
          } catch {
            s.enum_values = undefined;
          }
        }
      });
      for (let i = suggestions.length - 1; i >= 0; i--) {
        if (
          suggestions[i].kind === 'enum' &&
          suggestions[i].enum_values === undefined
        ) {
          suggestions.splice(i, 1);
        }
      }
    }

    suggestions.sort(
      (a, b) => b.confidence - a.confidence || a.field.localeCompare(b.field),
    );
    return {
      datasource_id: datasourceId,
      table_name: tableName,
      sampled_rows: rows.length,
      suggestions: suggestions.map(({ reason_params, ...s }) => ({
        ...s,
        comment: comments.get(s.field) ?? null,
        reason: tr(`semantic.suggest_reason.${s.reason_key}`, reason_params),
      })),
    };
  }

  async accept(
    items: SemanticProposalItemDto[],
  ): Promise<ProposalAcceptResult> {
    const accepted: ProposalAcceptOutcome[] = [];
    const failed: ProposalAcceptFailure[] = [];
    const comments = new Map<string, Map<string, string>>();
    for (const item of items) {
      const base: AcceptBase = {
        datasource_id: item.datasource_id,
        table_name: item.table_name,
        field_name: item.field_name,
        kind: item.kind,
      };
      const scope = item.scope ?? 'WORKSPACE';
      try {
        if (item.kind === 'metric') {
          const aggregation = (item.aggregation ?? 'SUM') as AtomicAggregation;
          const res = await this.metricService.upsert({
            name: item.field_name,
            code:
              item.metric_name ??
              metricCode(item.field_name, item.aggregation ?? 'SUM'),
            kind: 'atomic',
            scope,
            definition: {
              datasource_id: item.datasource_id,
              table_name: item.table_name,
              field_name: item.field_name,
              aggregation,
            },
          });
          accepted.push(
            res.applied
              ? { ...base, applied: true, id: res.id }
              : { ...base, applied: false, request_id: res.request_id },
          );
          continue;
        }
        const meaning =
          item.meaning?.trim() ||
          (await this.columnComment(comments, item)) ||
          '';
        if (!meaning) {
          failed.push({
            ...base,
            error: tr('semantic.suggest_meaning_required', {
              field: item.field_name,
            }),
          });
          continue;
        }
        const role =
          (item.role as
            | 'metric'
            | 'dimension'
            | 'time'
            | 'other'
            | undefined) ?? (item.kind === 'enum' ? 'dimension' : undefined);
        const res = await this.semanticService.upsert({
          entity_type: 'field',
          scope,
          datasource_id: item.datasource_id,
          table_name: item.table_name,
          field_name: item.field_name,
          role,
          meaning,
          enum_values: item.enum_values?.map((value) => ({ value })),
        });
        accepted.push(
          res.applied
            ? { ...base, applied: true, id: res.id }
            : { ...base, applied: false, request_id: res.request_id },
        );
      } catch (e) {
        failed.push({
          ...base,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return { accepted, failed };
  }

  /** Column comments of one table, cached per datasource for one accept call. */
  private async columnComment(
    cache: Map<string, Map<string, string>>,
    item: SemanticProposalItemDto,
  ): Promise<string | null> {
    const key = `${item.datasource_id}:${item.table_name}`;
    let tableComments = cache.get(key);
    if (!tableComments) {
      tableComments = new Map();
      cache.set(key, tableComments);
      const ds = await this.datasourceService.findOne(item.datasource_id);
      const table = (ds.tables ?? []).find(
        (t) => t.tableName === item.table_name,
      );
      for (const f of table?.fields ?? []) {
        if (f.fieldComment) tableComments.set(f.fieldName, f.fieldComment);
      }
    }
    return tableComments.get(item.field_name) ?? null;
  }
}
