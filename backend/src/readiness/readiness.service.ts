// Workspace readiness (semantic-layer dev plan M6; NVIDIA auto-ontology
// mcp/auto_ontology_mcp/readiness.py is the reference, re-implemented): ONE
// call that tells a new workspace why it cannot answer yet, before a user
// asks and gets a bad or empty result.
//
//   fail — no usable datasource (none bound / no configuration), no checked
//          table anywhere, no usable LLM model (LlmService.resolveModel, the
//          same resolution the chat pipeline uses)
//   warn — the relation graph has no FK edge (the M1 suggestions complete it),
//          the semantic layer is empty, vector search is unavailable (recall
//          degrades to keyword-only), the workspace's default daily LLM
//          character budget is 0
//
// buildReadiness is PURE (facts → report, unit-tested); the service only
// gathers the facts. Scoped to the caller's oid; any member may call it.
//
// Known limitations (next to the code that owns them): structural only — a
// datasource whose database is down, a wrong password or a model whose
// provider rejects the key all read "ok" (no connection is opened; the model
// check constructs the client without a network call); the semantic check
// counts rows of the caller's workspace only; the budget check reads the
// workspace `default` row only (a per-user 0 row is not seen); the vector flag
// is the process-wide one, not per workspace.
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { RequestContext } from '../common/context/request-context';
import { tr } from '../common/i18n/translate';
import { PrismaService } from '../database/prisma.service';
import {
  normalizeTableRelation,
  relationIdNamesOf,
} from '../datasource/m-schema.builder';
import { LlmService } from '../llm/llm.service';
import { VectorService } from '../vector/vector.service';

export type ReadinessStatus = 'ok' | 'warn' | 'fail';
export type ReadinessKey =
  | 'datasource'
  | 'tables'
  | 'llm'
  | 'relations'
  | 'semantic'
  | 'vector'
  | 'budget';

export interface ReadinessCheck {
  key: ReadinessKey;
  status: ReadinessStatus;
  /** Server-localized explanation of the finding. */
  detail: string;
}

export interface ReadinessReport {
  /** false as soon as one check fails. */
  ready: boolean;
  checks: ReadinessCheck[];
}

/** What the service measured about the workspace. */
export interface ReadinessFacts {
  usableDatasources: number;
  checkedTables: number;
  fkEdges: number;
  semanticRows: number;
  llmUsable: boolean;
  vectorAvailable: boolean;
  /** Workspace default daily character limit; null = no row (unlimited). */
  dailyLimit: number | null;
}

/** The verdict table — pure, so every fail / warn / ok combination is testable. */
export function buildReadiness(f: ReadinessFacts): ReadinessReport {
  const check = (
    key: ReadinessKey,
    status: ReadinessStatus,
  ): ReadinessCheck => ({
    key,
    status,
    detail: tr(`readiness.${key}_${status}`),
  });
  const checks: ReadinessCheck[] = [
    check('datasource', f.usableDatasources > 0 ? 'ok' : 'fail'),
    check('tables', f.checkedTables > 0 ? 'ok' : 'fail'),
    check('llm', f.llmUsable ? 'ok' : 'fail'),
    check('relations', f.fkEdges > 0 ? 'ok' : 'warn'),
    check('semantic', f.semanticRows > 0 ? 'ok' : 'warn'),
    check('vector', f.vectorAvailable ? 'ok' : 'warn'),
    check('budget', f.dailyLimit !== null && f.dailyLimit <= 0 ? 'warn' : 'ok'),
  ];
  return { ready: !checks.some((c) => c.status === 'fail'), checks };
}

/** A datasource is usable when it carries a connection configuration. */
export const isUsableDatasource = (d: {
  configuration: string | null;
}): boolean => !!d.configuration && d.configuration.trim() !== '';

@Injectable()
export class ReadinessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly vector: VectorService,
  ) {}

  async check(): Promise<ReadinessReport> {
    const oid = RequestContext.getUser()?.oid;
    if (oid === undefined) {
      throw new UnauthorizedException(tr('readiness.no_context'));
    }
    const datasources = await this.prisma.datasource.findMany({
      where: { oid },
      select: {
        configuration: true,
        tableRelation: true,
        tables: {
          select: {
            id: true,
            tableName: true,
            checked: true,
            fields: { select: { id: true, fieldName: true } },
          },
        },
      },
    });
    const [tableRows, fieldRows, budget, model] = await Promise.all([
      this.prisma.tableSemantic.count({ where: { oid } }),
      this.prisma.fieldSemantic.count({ where: { oid } }),
      this.prisma.queryBudget.findFirst({
        where: { oid, subjectType: 'default' },
        select: { dailyLimit: true },
      }),
      this.llm.resolveModel(),
    ]);
    return buildReadiness({
      usableDatasources: datasources.filter(isUsableDatasource).length,
      checkedTables: datasources.reduce(
        (n, d) => n + d.tables.filter((t) => t.checked).length,
        0,
      ),
      fkEdges: datasources.reduce(
        (n, d) =>
          n +
          normalizeTableRelation(d.tableRelation, relationIdNamesOf(d.tables))
            .length,
        0,
      ),
      semanticRows: tableRows + fieldRows,
      llmUsable: model !== null,
      vectorAvailable: this.vector.available,
      dailyLimit: budget?.dailyLimit ?? null,
    });
  }
}
