/** The wiring of the SQL retry gate `filter_value_domain`: the complete enum
 *  domains of the round's allowed tables (semantic/enum-domains.ts) → the
 *  pure verifier (sql-filter-domain-verify.ts) → the two texts a rejection
 *  carries. Kept out of chat.service.ts (eslint max-lines) and out of the
 *  pure verifier — this is the only step of the gate that touches the
 *  database. Fails open: no domains, an unparsable statement or a loader
 *  error all resolve to `null` (round passes). */
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../database/prisma.service';
import type { EngineType } from '../llm/ai-question';
import { loadEnumDomains } from '../semantic/enum-domains';
import {
  renderDomainFeedback,
  repeatViolations,
  verifyFilterValues,
  type DomainViolation,
} from './sql-filter-domain-verify';

export interface DomainGateHit {
  /** User-facing, localized: one clause per violation. */
  cause: string;
  /** LLM feedback: every violation with its closest candidate values. */
  error: string;
  /** The violations themselves (the values pause offers their candidates). */
  violations: DomainViolation[];
}

/** `previous`: the domain violations an earlier round of the SAME run was
 *  rejected for. A retry that still compares the same column to the same
 *  literal in a shape the parser does not read (OR / NOT, an alias) is
 *  rejected again with the same candidates (GATE-DOMAIN). */
export async function domainGateCheck(o: {
  prisma: PrismaService;
  logger: Logger;
  datasourceId: number;
  tableNames: string[];
  engine: EngineType;
  sql: string;
  previous?: readonly DomainViolation[];
  userText: (v: DomainViolation) => string;
}): Promise<DomainGateHit | null> {
  const domains = await loadEnumDomains(
    o.prisma,
    o.datasourceId,
    o.tableNames,
    o.logger,
  );
  if (domains.length === 0) return null;
  const verdict = verifyFilterValues(o.sql, o.engine, domains);
  if (verdict.ok && o.previous?.length) {
    const repeats = repeatViolations(o.sql, o.previous);
    if (repeats.length) {
      return {
        cause: repeats.map((v) => o.userText(v)).join('；'),
        error: renderDomainFeedback(repeats),
        violations: repeats,
      };
    }
  }
  if (verdict.ok) return null;
  return {
    cause: verdict.violations.map((v) => o.userText(v)).join('；'),
    error: renderDomainFeedback(verdict.violations),
    violations: verdict.violations,
  };
}
