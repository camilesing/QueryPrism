// MetricFromRecordsService — atomic-metric proposals from 👍'd answers
// (semantic-layer dev plan M8). Reads the feedback rows of ONE datasource in
// the caller's workspace, extracts the aggregates of their SQL (pure:
// liked-sql-aggregates.ts), merges them into candidates with their evidence,
// drops the ones an atomic MetricDef already covers, and names the rest after
// the column comment (else the column name). Deterministic — no LLM.
//
// Nothing is written here: the admin accepts through the existing
// POST /system/semantic/propose/accept (kind 'metric'), which goes through
// MetricService.upsert — direct WORKSPACE write or a SemanticChangeRequest,
// version history and all — so the governance path is the only write path.
//
// Known limitations (next to the code that owns them): a 👍 is a weak label
// (the user may have liked the chart); only single-column aggregates of
// FROM / JOIN tables are recognised (see the extractor); the metric name on
// accept is the column name (the accept contract), the comment is shown in the
// proposal; records whose datasource is null (select-later chats) never take
// part; a record deleted after the scan simply disappears from the evidence.
import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { RequestContext } from '../common/context/request-context';
import { tr } from '../common/i18n/translate';
import { PrismaService } from '../database/prisma.service';
import { DatasourceService } from '../datasource/datasource.service';
import { engineFromDatasourceType } from '../llm/ai-question';
import {
  extractSqlAggregates,
  type SqlAggregate,
} from './liked-sql-aggregates';
import { metricCode, type AtomicAggregation } from './semantic-proposal';

export interface LikedMetricProposal {
  kind: 'metric';
  /** The aggregated column. */
  field: string;
  table_name: string;
  confidence: number;
  reason_key: 'liked_sql_aggregate';
  /** Server-localized reason. */
  reason: string;
  metric: { name: string; code: string; aggregation: AtomicAggregation };
  evidence: { record_ids: number[]; count: number };
}

export interface LikedMetricProposalResult {
  datasource_id: number;
  /** 👍'd records with SQL that were read. */
  scanned: number;
  /** Records whose SQL could not be parsed (or is not a SELECT). */
  skipped: number;
  suggestions: LikedMetricProposal[];
}

/** Most recent 👍'd records read per call when the caller gives no limit. */
export const LIKED_RECORDS_DEFAULT_LIMIT = 500;
export const LIKED_RECORDS_MAX_LIMIT = 5000;

/** An atomic definition as the extractor's merge key (aggregation, table, column). */
const definitionKey = (d: unknown): string => {
  const def = (d ?? {}) as {
    aggregation?: unknown;
    table_name?: unknown;
    field_name?: unknown;
  };
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return `${text(def.aggregation).toUpperCase()}|${text(def.table_name).toLowerCase()}|${text(def.field_name).toLowerCase()}`;
};

@Injectable()
export class MetricFromRecordsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly datasourceService: DatasourceService,
  ) {}

  async propose(
    datasourceId: number,
    limit = LIKED_RECORDS_DEFAULT_LIMIT,
  ): Promise<LikedMetricProposalResult> {
    const oid = RequestContext.getUser()?.oid;
    if (oid === undefined) {
      throw new UnauthorizedException(tr('semantic.no_context_user'));
    }
    // oid-scoped: another workspace's datasource is a 404, never a leak
    const ds = await this.datasourceService.findOne(datasourceId);
    const engine = engineFromDatasourceType(ds.type);
    if (!engine) {
      throw new BadRequestException(tr('semantic.liked_no_dialect'));
    }
    const cap = Math.max(
      1,
      Math.min(Math.floor(limit), LIKED_RECORDS_MAX_LIMIT),
    );
    const liked = await this.prisma.chatFeedback.findMany({
      where: {
        oid,
        rating: 1,
        record: { chat: { datasourceId }, sql: { not: null } },
      },
      select: { recordId: true, record: { select: { sql: true } } },
      orderBy: { recordId: 'desc' },
      take: cap,
    });
    const merged = new Map<
      string,
      { agg: SqlAggregate; recordIds: Set<number> }
    >();
    let skipped = 0;
    for (const row of liked) {
      const sql = row.record.sql ?? '';
      const scan = extractSqlAggregates(sql, engine);
      if (scan.skipped) {
        skipped++;
        continue;
      }
      for (const agg of scan.aggregates) {
        const key = `${agg.aggregation}|${agg.table!.toLowerCase()}|${agg.column.toLowerCase()}`;
        const entry = merged.get(key) ?? { agg, recordIds: new Set<number>() };
        entry.recordIds.add(row.recordId);
        merged.set(key, entry);
      }
    }
    const existing = await this.prisma.metricDef.findMany({
      where: { oid, kind: 'atomic' },
      select: { definition: true },
    });
    const taken = new Set(existing.map((m) => definitionKey(m.definition)));
    const comments = new Map<string, string>();
    for (const t of ds.tables ?? []) {
      for (const f of t.fields ?? []) {
        comments.set(
          `${t.tableName.toLowerCase()}.${f.fieldName.toLowerCase()}`,
          (f.customComment || f.fieldComment || '').trim(),
        );
      }
    }
    const suggestions: LikedMetricProposal[] = [];
    for (const { agg, recordIds } of merged.values()) {
      const table = agg.table!;
      const key = `${agg.aggregation}|${table.toLowerCase()}|${agg.column.toLowerCase()}`;
      if (taken.has(key)) continue;
      const record_ids = [...recordIds].sort((a, b) => b - a);
      suggestions.push({
        kind: 'metric',
        field: agg.column,
        table_name: table,
        // evidence-scaled: one 👍 is a hint, five are a pattern
        confidence: Math.min(1, 0.5 + 0.1 * record_ids.length),
        reason_key: 'liked_sql_aggregate',
        reason: tr('semantic.suggest_reason.liked_sql_aggregate', {
          aggregation: agg.aggregation,
          count: record_ids.length,
        }),
        metric: {
          name:
            comments.get(
              `${table.toLowerCase()}.${agg.column.toLowerCase()}`,
            ) || agg.column,
          code: metricCode(agg.column, agg.aggregation),
          aggregation: agg.aggregation,
        },
        evidence: { record_ids, count: record_ids.length },
      });
    }
    suggestions.sort(
      (a, b) =>
        b.evidence.count - a.evidence.count ||
        a.table_name.localeCompare(b.table_name) ||
        a.field.localeCompare(b.field),
    );
    return {
      datasource_id: datasourceId,
      scanned: liked.length,
      skipped,
      suggestions,
    };
  }
}
