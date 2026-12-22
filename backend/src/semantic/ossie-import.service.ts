/** OssieImportService — the I/O half of the Apache Ossie import (semantic-layer
 *  dev plan M5): ownership of the datasource, table / field existence (a row
 *  naming something the datasource does not have fails per row — the plan's
 *  rule, stricter than the JSON import), then BOTH existing import services.
 *  Nothing is written here that they do not already write: validation,
 *  upsert, version history and layer authority are theirs.
 *
 *  Known limitations (next to the code that owns them): the existence check
 *  is a snapshot — a table synced away between the check and the write is
 *  still applied by importJson (same as the JSON import); a measure whose
 *  table exists but whose column does not is reported, not applied. */
import { BadRequestException, Injectable } from '@nestjs/common';
import { DatasourceService } from '../datasource/datasource.service';
import { tr } from '../common/i18n/translate';
import { MetricImportService } from './metric-import.service';
import { SemanticImportService } from './semantic-import.service';
import {
  convertOssieDocument,
  isOssieDocument,
  parseOssieYaml,
} from './ossie-import';
import { mergeImportSummaries, type ImportSummary } from './import-values';

export type OssiePart = 'semantics' | 'metrics' | 'all';

@Injectable()
export class OssieImportService {
  constructor(
    private readonly datasourceService: DatasourceService,
    private readonly semanticImport: SemanticImportService,
    private readonly metricImport: MetricImportService,
  ) {}

  /** Parse YAML text and import; a malformed document or a non-Ossie shape is
   *  a 400 before anything is written. */
  async importYaml(
    datasourceId: number,
    yaml: string,
    part: OssiePart = 'all',
  ): Promise<ImportSummary> {
    let doc: unknown;
    try {
      doc = parseOssieYaml(yaml);
    } catch {
      throw new BadRequestException(tr('semantic.ossie_bad_yaml'));
    }
    return this.importDocument(datasourceId, doc, part);
  }

  async importDocument(
    datasourceId: number,
    doc: unknown,
    part: OssiePart = 'all',
  ): Promise<ImportSummary> {
    if (!isOssieDocument(doc)) {
      throw new BadRequestException(tr('semantic.ossie_bad_document'));
    }
    // oid-scoped: another workspace's datasource is a 404, never a leak
    const ds = await this.datasourceService.findOne(datasourceId);
    const tables = new Map(
      (ds.tables ?? []).map((t) => [
        t.tableName,
        new Set((t.fields ?? []).map((f) => f.fieldName)),
      ]),
    );
    const conv = convertOssieDocument(doc, {
      datasourceId,
      nonAtomicReason: tr('semantic.ossie_non_atomic_expr'),
    });
    // conversion failures belong to their part: table / field rows to the
    // semantics route, measure rows to the metrics route
    const isMeasure = (row: string) => row.startsWith('measure:');
    const failed: ImportSummary['failed'] = conv.failures
      .filter((f) =>
        part === 'metrics'
          ? isMeasure(f.row)
          : part === 'semantics'
            ? !isMeasure(f.row)
            : true,
      )
      .map((f) => ({
        row: f.row,
        reason: f.reason.startsWith('ossie_')
          ? tr(`semantic.${f.reason}`)
          : f.reason,
      }));
    const semantics: typeof conv.semantics = [];
    if (part !== 'metrics') {
      for (const row of conv.semantics) {
        const fields = tables.get(row.table_name ?? '');
        if (!fields) {
          failed.push({
            row: `${row.entity_type}:${row.table_name}`,
            reason: tr('semantic.table_not_in_datasource', {
              name: row.table_name ?? '',
            }),
          });
          continue;
        }
        if (
          row.entity_type === 'field' &&
          row.field_name &&
          !fields.has(row.field_name)
        ) {
          failed.push({
            row: `field:${row.table_name}.${row.field_name}`,
            reason: tr('semantic.ossie_field_not_in_table', {
              table: row.table_name ?? '',
              field: row.field_name,
            }),
          });
          continue;
        }
        semantics.push(row);
      }
    }
    const metrics: typeof conv.metrics = [];
    if (part !== 'semantics') {
      for (const row of conv.metrics) {
        const fields = tables.get(row.table_name ?? '');
        if (!fields) {
          failed.push({
            row: `metric:${row.name}`,
            reason: tr('semantic.table_not_in_datasource', {
              name: row.table_name ?? '',
            }),
          });
          continue;
        }
        if (row.field_name && !fields.has(row.field_name)) {
          failed.push({
            row: `metric:${row.name}`,
            reason: tr('semantic.ossie_field_not_in_table', {
              table: row.table_name ?? '',
              field: row.field_name,
            }),
          });
          continue;
        }
        metrics.push(row);
      }
    }
    const empty: ImportSummary = {
      applied: 0,
      by_scope: { GLOBAL: 0, WORKSPACE: 0, PERSONAL: 0 },
      failed: [],
    };
    const sem =
      part === 'metrics'
        ? empty
        : await this.semanticImport.importJson(semantics);
    const met =
      part === 'semantics'
        ? empty
        : await this.metricImport.importJsonMetrics(metrics);
    // conversion-time failures (unknown table / column, non-atomic measure)
    // come first, then whatever the import services reported per row
    const merged = mergeImportSummaries(sem, met);
    return { ...merged, failed: [...failed, ...merged.failed] };
  }
}
