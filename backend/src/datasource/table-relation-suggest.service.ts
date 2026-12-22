// table-relation-suggest.service — the I/O half of the relation editor's
// "suggest relations" action: samples every checked table once, hands the
// samples to the pure planner (table-relation-suggest.ts), runs one
// containment probe per undecided pair under a budget, and localizes the
// reasons. Read-only: it never writes Datasource.tableRelation — the admin
// adds suggestions to the canvas and saves as with a hand-drawn edge, so
// the save + version history path is the only write.
//
// Ownership: DatasourceService.findOne scopes by the caller's oid and
// throws 404 for another workspace's datasource. The controller adds
// WsAdminGuard (the canvas is admin-only).
//
// Known limitations (next to the code that owns them):
// - Samples are the connector's unordered first-N rows; see the pure module
//   for how a poor sample may or may not drop a pair.
// - A table whose sample could not be taken (query error) still offers
//   candidates by declared type, all undecided — the probe decides.
// - Budget is `relation.suggest_max_probes` probe PAIRS (a text retry is not
//   counted) or 60 s from the first sample, whichever comes first; the
//   response carries `truncated: true` when pairs were left unprobed.
// - Excel datasources are probed with ANSI quoting, the style their own
//   connector uses; a probe the Excel engine rejects is skipped, not fatal.
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { resolveEmbeddingConfig } from '../common/config/embedding-config';
import { RequestContext } from '../common/context/request-context';
import { tr } from '../common/i18n/translate';
import { PrismaService } from '../database/prisma.service';
import type { DbConnector } from './db-connector/db-connector.interface';
import { DatasourceService } from './datasource.service';
import { normalizeDatasourceType } from './datasource-type';
import { normalizeTableRelation, relationIdNamesOf } from './m-schema.builder';
import {
  MIN_CONTAINMENT,
  buildProbeSql,
  buildRelationSuggestions,
  familiesDiffer,
  judgeProbe,
  planRelationProbes,
  type ConfirmedCandidate,
  type ProbeVerdict,
  type RelationCandidate,
  type RelationSuggestResult,
  type RelationSuggestion,
  type SuggestField,
  type SuggestTable,
  type TableSample,
} from './table-relation-suggest';
import type { QuoteStyle } from './sql-quote';

/** Wall-clock budget of one suggestion request, from the first sample. */
export const SUGGEST_BUDGET_MS = 60_000;

@Injectable()
export class TableRelationSuggestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly datasourceService: DatasourceService,
  ) {}

  async suggest(datasourceId: number): Promise<RelationSuggestResult> {
    if (RequestContext.getUser()?.oid === undefined) {
      throw new UnauthorizedException(tr('common.ws_unresolved'));
    }
    const cfg = await resolveEmbeddingConfig(this.prisma);
    // 404 for another workspace's datasource.
    const ds = await this.datasourceService.findOne(datasourceId);
    const tables: SuggestTable[] = (ds.tables ?? []).map((t) => ({
      tableName: t.tableName,
      checked: t.checked,
      fields: [...(t.fields ?? [])]
        .sort((a, b) => (a.fieldIndex ?? 0) - (b.fieldIndex ?? 0))
        .map<SuggestField>((f) => ({
          fieldName: f.fieldName,
          fieldType: f.fieldType,
          isPrimaryKey: f.isPrimaryKey,
          checked: f.checked,
        })),
    }));
    const edges = normalizeTableRelation(
      ds.tableRelation,
      relationIdNamesOf(ds.tables ?? []),
    );
    const style: QuoteStyle =
      normalizeDatasourceType(ds.type) === 'mysql' ? 'mysql' : 'ansi';
    const types = new Map<string, string | null>();
    for (const t of tables) {
      for (const f of t.fields)
        types.set(`${t.tableName}.${f.fieldName}`, f.fieldType);
    }

    const started = Date.now();
    const confirmed: ConfirmedCandidate[] = [];
    let probed = 0;
    let truncated = false;

    await this.datasourceService.withConnection(datasourceId, async (c) => {
      const samples = new Map<string, TableSample>();
      for (const t of tables) {
        if (!t.checked || t.fields.length === 0) continue;
        if (Date.now() - started > SUGGEST_BUDGET_MS) {
          truncated = true;
          break;
        }
        const sample = await this.sample(
          c,
          t.tableName,
          t.fields.map((f) => f.fieldName),
          cfg.semanticProposalSampleRows,
        );
        if (sample) samples.set(t.tableName, sample);
      }
      for (const cand of planRelationProbes(tables, edges, samples)) {
        if (cand.confirmedBySample) {
          confirmed.push({
            ...cand,
            containment: cand.containmentSample as number,
            containmentSource: 'sample',
          });
          continue;
        }
        if (
          probed >= cfg.relationSuggestMaxProbes ||
          Date.now() - started > SUGGEST_BUDGET_MS
        ) {
          truncated = true;
          break;
        }
        probed += 1;
        const containment = await this.probe(c, cand, style, types);
        if (containment !== null && containment >= MIN_CONTAINMENT) {
          confirmed.push({ ...cand, containment, containmentSource: 'probe' });
        }
      }
    });

    const suggestions: RelationSuggestion[] = buildRelationSuggestions(
      confirmed,
    ).map((s) => ({
      ...s,
      reason: tr(`datasource.relation.suggest_reason_${s.reason_key}`),
    }));
    return { datasource_id: datasourceId, suggestions, probed, truncated };
  }

  /** First-N rows of one table, columns in field-metadata order. When the
   *  stored metadata is out of step with the live table (row width differs),
   *  the live column order wins. undefined when the sample failed. */
  private async sample(
    c: DbConnector,
    tableName: string,
    metadataColumns: string[],
    limit: number,
  ): Promise<TableSample | undefined> {
    try {
      const rows = await c.getTableSampleData(tableName, limit);
      let columns = metadataColumns;
      const width = rows[0]?.length ?? 0;
      if (rows.length > 0 && width !== columns.length) {
        const live = await c.getFields(tableName);
        if (live.length === width) columns = live.map((f) => f.fieldName);
      }
      return { columns, rows, complete: rows.length < limit };
    } catch {
      return undefined;
    }
  }

  /** Containment of one candidate pair, or null when nothing was decided.
   *  Retried once with both sides cast to text when the statement failed or
   *  the families differ and nothing matched (a text FK against an integer
   *  key on a strict engine). */
  private async probe(
    c: DbConnector,
    cand: RelationCandidate,
    style: QuoteStyle,
    types: Map<string, string | null>,
  ): Promise<number | null> {
    const pair = {
      fromTable: cand.fromTable,
      fromField: cand.fromField,
      toTable: cand.toTable,
      toField: cand.toField,
    };
    const differ = familiesDiffer(
      types.get(`${cand.fromTable}.${cand.fromField}`) ?? null,
      types.get(`${cand.toTable}.${cand.toField}`) ?? null,
    );
    const run = async (asText: boolean): Promise<ProbeVerdict | null> => {
      const res = await c.execSql(buildProbeSql(pair, style, asText));
      return judgeProbe(res.rows[0]);
    };
    let verdict: ProbeVerdict | null = null;
    let failed = false;
    try {
      verdict = await run(false);
    } catch {
      failed = true;
    }
    if (failed || (verdict && differ && verdict.matched === 0)) {
      try {
        const retry = await run(true);
        if (retry !== null) return retry.containment;
      } catch {
        // the first attempt stands
      }
    }
    return verdict ? verdict.containment : null;
  }
}
