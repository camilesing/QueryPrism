/** intent-gates — the two DETERMINISTIC intent-stage gates of one runCore
 *  round, run as one call from chat.service.ts (eslint max-lines): the
 *  opt-in filter-value-domain check (`domain_check.enabled`, gate
 *  `filter_value_domain`, filter-domain-gate.ts) and the opt-in join fan-out
 *  check (`fanout_check.enabled`, gate `join_fanout`, join-fanout-gate.ts).
 *  Both run on the RAW SQL before the LLM intent cross-check, both fail open,
 *  and the first hit wins (a domain miss can still pause for a value; a
 *  fan-out miss only retries). An unknown datasource type gives no dialect to
 *  parse under: nothing runs.
 *  Known limitation: with both switches on, a SQL that trips both is reported
 *  as the domain miss only — the fan-out finding re-surfaces on the retry. */
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../database/prisma.service';
import type { DatasourceService } from '../datasource/datasource.service';
import type { TableRelationEdge } from '../datasource/m-schema.builder';
import { engineFromDatasourceType, type EngineType } from '../llm/ai-question';
import { domainGateCheck } from './filter-domain-gate';
import { fanoutGateCheck } from './join-fanout-gate';
import type { DomainViolation } from './sql-filter-domain-verify';
// chat.service.ts binds the previous round's violations through this module
export type { DomainViolation };
import type { FanoutViolation } from './sql-join-fanout-verify';
import type { ChatMessages } from './chat-messages';
import type { EmbeddingConfig } from '../common/config/embedding-config';

export type DeterministicIntentHit =
  | {
      gate: 'filter_value_domain';
      cause: string;
      error: string;
      violations: DomainViolation[];
    }
  | { gate: 'join_fanout'; cause: string; error: string };

export async function deterministicIntentGates(o: {
  prisma: PrismaService;
  logger: Logger;
  datasourceService: Pick<DatasourceService, 'withConnection'>;
  datasourceId: number;
  /** Rows the fan-out gate may sample per table (`semantic.proposal_sample_rows`). */
  sampleRows: number;
  tableNames: string[];
  dsType: string;
  sql: string;
  domainEnabled: boolean;
  /** Domain violations an earlier round of the run was rejected for. */
  domainPrevious?: readonly DomainViolation[];
  fanoutEnabled: boolean;
  relationEdges: readonly TableRelationEdge[];
  tables: ReadonlyArray<{
    tableName: string;
    fields: ReadonlyArray<{ fieldName: string; isPrimaryKey: boolean }>;
  }>;
  domainUserText: (v: DomainViolation) => string;
  fanoutUserText: (v: FanoutViolation) => string;
}): Promise<DeterministicIntentHit | null> {
  if (!o.domainEnabled && !o.fanoutEnabled) return null;
  const engine: EngineType | null = engineFromDatasourceType(o.dsType);
  if (!engine) return null;
  if (o.domainEnabled) {
    const hit = await domainGateCheck({
      prisma: o.prisma,
      logger: o.logger,
      datasourceId: o.datasourceId,
      tableNames: o.tableNames,
      engine,
      sql: o.sql,
      previous: o.domainPrevious,
      userText: o.domainUserText,
    });
    if (hit) return { gate: 'filter_value_domain', ...hit };
  }
  if (o.fanoutEnabled) {
    const hit = await fanoutGateCheck({
      datasourceId: o.datasourceId,
      engine,
      sql: o.sql,
      relationEdges: o.relationEdges,
      tables: o.tables,
      sampleOf: (table) =>
        o.datasourceService.withConnection(o.datasourceId, (c) =>
          c.getTableSampleData(table, o.sampleRows),
        ),
      userText: o.fanoutUserText,
    });
    if (hit) return { gate: 'join_fanout', cause: hit.cause, error: hit.error };
  }
  return null;
}

/** chat.service.ts's call site, kept here so the service file stays under
 *  its max-lines pin: binds the round's config, datasource and the two
 *  localized user texts to `deterministicIntentGates`. */
export async function runIntentGates(o: {
  prisma: PrismaService;
  logger: Logger;
  datasourceService: Pick<DatasourceService, 'withConnection'>;
  datasourceId: number;
  ds: { type: string };
  tables: ReadonlyArray<{
    tableName: string;
    fields: ReadonlyArray<{ fieldName: string; isPrimaryKey: boolean }>;
  }>;
  relationEdges: readonly TableRelationEdge[];
  allowedTables: string[];
  sql: string;
  domainPrevious?: readonly DomainViolation[];
  cfg: Pick<
    EmbeddingConfig,
    'domainCheckEnabled' | 'fanoutCheckEnabled' | 'semanticProposalSampleRows'
  >;
  msgs: ChatMessages;
}): Promise<DeterministicIntentHit | null> {
  const sideText = (s: { table: string; column: string }) =>
    `${s.table}.${s.column}`;
  return deterministicIntentGates({
    prisma: o.prisma,
    logger: o.logger,
    datasourceService: o.datasourceService,
    datasourceId: o.datasourceId,
    sampleRows: o.cfg.semanticProposalSampleRows,
    tableNames: o.allowedTables,
    dsType: o.ds.type,
    sql: o.sql,
    domainEnabled: o.cfg.domainCheckEnabled,
    domainPrevious: o.domainPrevious,
    fanoutEnabled: o.cfg.fanoutCheckEnabled,
    relationEdges: o.relationEdges,
    tables: o.tables,
    domainUserText: (v) =>
      o.msgs.filterValueNotInDomain(v.literal, sideText(v)),
    fanoutUserText: (v) =>
      o.msgs.joinFanout(sideText(v.left), sideText(v.right)),
  });
}
