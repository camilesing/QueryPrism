/** Complete enum domains of DIMENSION fields — the data source of the SQL
 *  retry gate `filter_value_domain` (chat/sql-filter-domain-verify.ts).
 *
 *  A standalone loader, not a SemanticService method (that file sits on its
 *  eslint max-lines baseline), with the same visibility rule as
 *  effectiveAnnotations — enabled rows of GLOBAL / the actor's WORKSPACE /
 *  the actor's own PERSONAL scope, the effective row per `table.field`
 *  natural key — but, unlike it, the value lists are NOT capped for the
 *  prompt: the gate must see every value. Only `role: 'dimension'` rows with
 *  a cached `enumValues` take part. That cache is backfilled only while the
 *  distinct count stays under `semantic.enum_max_values`, so every list here
 *  is COMPLETE; time / metric / other roles are skipped on purpose (a
 *  datetime column with few distinct values would otherwise flag a plain
 *  date literal). Any failure resolves to [] — the gate fails open. */
import { Logger } from '@nestjs/common';
import { RequestContext } from '../common/context/request-context';
import { PrismaService } from '../database/prisma.service';
import { enumEntries } from './semantic.service';
import { pickEffectiveRow } from './semantic-policy';

/** Structurally the verifier's `EnumDomain` (chat/sql-filter-domain-verify). */
export interface EnumDomainRow {
  tableName: string;
  fieldName: string;
  values: string[];
}

export async function loadEnumDomains(
  prisma: PrismaService,
  datasourceId: number,
  tableNames: string[],
  logger: Logger,
): Promise<EnumDomainRow[]> {
  const user = RequestContext.getUser();
  const names = [...new Set(tableNames.filter((n) => n && n.trim()))];
  if (!user || names.length === 0) return [];
  try {
    const rows = await prisma.fieldSemantic.findMany({
      where: {
        datasourceId,
        tableName: { in: names },
        fieldName: { not: '' },
        enabled: true,
        role: 'dimension',
        OR: [
          { scope: 'GLOBAL' },
          { scope: 'WORKSPACE', oid: user.oid },
          { scope: 'PERSONAL', oid: user.oid, ownerUid: user.id },
        ],
      },
    });
    const byKey = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = `${r.tableName}.${r.fieldName}`;
      byKey.set(key, [...(byKey.get(key) ?? []), r]);
    }
    const out: EnumDomainRow[] = [];
    for (const list of byKey.values()) {
      const effective = pickEffectiveRow(list);
      if (!effective) continue;
      const values = enumEntries(effective.enumValues).map((e) => e.value);
      if (values.length > 0) {
        out.push({
          tableName: effective.tableName,
          fieldName: effective.fieldName,
          values,
        });
      }
    }
    return out;
  } catch (e) {
    logger.warn(
      `enum domains unavailable for datasource #${datasourceId}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return [];
  }
}
