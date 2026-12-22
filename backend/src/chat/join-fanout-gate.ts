/** The wiring of the SQL retry gate `join_fanout`: resolve per-side key
 *  evidence for the parsed JOIN pairs and render a rejection. Kept out of
 *  chat.service.ts (eslint max-lines) and out of the pure verifier — this is
 *  the only step that may touch the database (samples). Fails open: nothing
 *  to judge, an unparsable statement or a sampling error all resolve to null.
 *
 *  Evidence per side, first match wins: `Field.isPrimaryKey` → key-like; the
 *  side is the key (PK) side of a saved relation-graph edge → key-like;
 *  otherwise a sample of the table (the caller's `sampleOf`, at most
 *  `semantic.proposal_sample_rows` rows) with >= 5 non-null values: unique
 *  ratio >= 0.95 → key-like, below → duplicates (false); no sample / too few
 *  values / unknown column → null (unknown).
 *
 *  Known limitations: the chat pipeline holds NO sample cache (the sample
 *  library was removed), so the gate samples by itself — one read per table
 *  per round, only for sides that PK / graph evidence could not settle, and
 *  only while the gate is on (default off). Sample columns are positional in
 *  the table's Field order (the same assumption as the semantic proposals). */
import type { TableRelationEdge } from '../datasource/m-schema.builder';
import type { EngineType } from '../llm/ai-question';
import {
  judgeFanout,
  parseJoins,
  renderFanoutFeedback,
  type FanoutViolation,
  type JoinSide,
  type KeyEvidence,
} from './sql-join-fanout-verify';

const MIN_KEY_SAMPLE = 5;
const KEY_UNIQUE_RATIO = 0.95;

export interface FanoutGateHit {
  /** User-facing, localized: one clause per violation. */
  cause: string;
  /** LLM feedback: every violating JOIN with the fix. */
  error: string;
  violations: FanoutViolation[];
}

export interface FanoutGateInput {
  datasourceId: number;
  engine: EngineType;
  sql: string;
  relationEdges: readonly TableRelationEdge[];
  tables: ReadonlyArray<{
    tableName: string;
    fields: ReadonlyArray<{ fieldName: string; isPrimaryKey: boolean }>;
  }>;
  /** Rows of one table aligned with its Field order; null when unavailable. */
  sampleOf: (table: string) => Promise<unknown[][] | null>;
  userText: (v: FanoutViolation) => string;
}

const sideKey = (s: JoinSide) => `${s.table}.${s.column}`;

export async function fanoutGateCheck(
  o: FanoutGateInput,
): Promise<FanoutGateHit | null> {
  const parse = parseJoins(o.sql, o.engine);
  if (parse.skipped || !parse.aggregate || parse.pairs.length === 0)
    return null;
  const byTable = new Map(o.tables.map((t) => [t.tableName.toLowerCase(), t]));
  const keyLikeOf = async (side: JoinSide): Promise<KeyEvidence> => {
    const table = byTable.get(side.table);
    const index =
      table?.fields.findIndex(
        (f) => f.fieldName.toLowerCase() === side.column,
      ) ?? -1;
    if (index >= 0 && table!.fields[index].isPrimaryKey) return true;
    if (
      o.relationEdges.some(
        (e) =>
          e.toTable.toLowerCase() === side.table &&
          e.toField.toLowerCase() === side.column,
      )
    ) {
      return true;
    }
    if (!table || index < 0) return null;
    let rows: unknown[][] | null;
    try {
      rows = await o.sampleOf(table.tableName);
    } catch {
      return null;
    }
    if (!rows) return null;
    const values = rows
      .map((r) => r[index])
      .filter((v) => v !== null && v !== undefined && v !== '');
    if (values.length < MIN_KEY_SAMPLE) return null;
    return new Set(values.map(String)).size / values.length >= KEY_UNIQUE_RATIO;
  };
  // one lookup (and at most one sample) per table.column of the round
  const evidence = new Map<string, KeyEvidence>();
  const resolve = async (side: JoinSide) => {
    const k = sideKey(side);
    if (!evidence.has(k)) evidence.set(k, await keyLikeOf(side));
    return evidence.get(k) ?? null;
  };
  for (const p of parse.pairs) {
    await resolve(p.left);
    await resolve(p.right);
  }
  const judged = judgeFanout(
    parse.pairs,
    true,
    (s) => evidence.get(sideKey(s)) ?? null,
  );
  if (judged.ok) return null;
  return {
    cause: judged.violations.map((v) => o.userText(v)).join('；'),
    error: renderFanoutFeedback(judged.violations),
    violations: judged.violations,
  };
}
