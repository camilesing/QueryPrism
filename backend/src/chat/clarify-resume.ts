// clarify-resume — the table subset a clarify resume runs on
// (ChatService.resumeClarified).
//
//  - a TABLE pause: this round's picks — latest answer wins;
//  - a VALUES pause (item 18): the pending payload lists options, not
//    candidates, so the tables picked in an earlier round live only on the
//    stored answer — they are carried (forced again, and kept on the answer
//    so the history label still lists them).
//
// The pause payload is a snapshot: a table may have been unselected or
// removed by a sync in the meantime. A stale PICK is refused BEFORE the claim
// (the record stays pending and the user can re-answer the card); a stale
// CARRIED table is dropped instead — it is not this round's pick and a values
// card cannot re-choose it. Neither is ever forced unchecked: the forced
// subset is stuffed into the schema without a second look.
//
// No Nest deps beyond the exception and no Prisma — unit-testable: the caller
// hands in the loader and the localized messages.
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { ChatMessages } from './chat-messages';
import { clarifyAnswerTablePicks } from './prompt-rounds';

/** What the datasource must expose about its tables — a structural slice of
 *  DatasourceService.findOne's row, so the helper stays free of the service. */
export interface ResumeTableRow {
  id: number;
  checked: boolean;
}

export interface ResumeTablesInput {
  /** This round's picks (a table pause); empty for a values / text answer. */
  wanted: readonly number[];
  /** The pending pause is a values pause (its payload has no candidates). */
  valuesPause: boolean;
  /** The answer the previous round stored. */
  priorAnswer: Prisma.JsonValue | null;
  /** The chat's datasource; null = none picked yet (nothing can be checked). */
  datasourceId: number | null;
  findOne: (id: number) => Promise<{ tables: ResumeTableRow[] }>;
  messages: Pick<ChatMessages, 'datasourceRequired' | 'clarifyTablesInvalid'>;
}

export interface ResumeTables {
  /** The forced subset; empty = the run recalls on its own. */
  ids: number[];
  /** Names of the CARRIED picks (this round's own come from the payload). */
  carried: Map<number, string>;
}

export async function resolveResumeTables(
  o: ResumeTablesInput,
): Promise<ResumeTables> {
  const checkedIds = async (): Promise<Set<number>> => {
    if (o.datasourceId == null) {
      throw new BadRequestException(o.messages.datasourceRequired);
    }
    const current = await o.findOne(o.datasourceId);
    return new Set(current.tables.filter((t) => t.checked).map((t) => t.id));
  };
  if (o.wanted.length > 0) {
    const checked = await checkedIds();
    if (o.wanted.some((id) => !checked.has(id))) {
      throw new BadRequestException(o.messages.clarifyTablesInvalid);
    }
    return { ids: [...o.wanted], carried: new Map() };
  }
  const carried = o.valuesPause
    ? clarifyAnswerTablePicks(o.priorAnswer)
    : new Map<number, string>();
  if (carried.size > 0 && o.datasourceId != null) {
    const checked = await checkedIds();
    for (const id of [...carried.keys()]) {
      if (!checked.has(id)) carried.delete(id);
    }
  }
  return { ids: [...carried.keys()], carried };
}
