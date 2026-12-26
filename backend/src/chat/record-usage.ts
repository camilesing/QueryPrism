// record-usage — the reader behind `GET /chat/record/:rid/usage`, kept out
// of chat.service.ts (eslint max-lines). The record is read oid-scoped like
// every other record route (own records, or unowned ones), with its logs minus
// the GENERATE_RECOMMENDED_QUESTIONS background log (a fire-and-forget
// cache-warmer, not user-billed), and aggregated in the light form: the step
// list with durations, no LLM payloads (those live behind /record/:rid/log).
import { NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../database/prisma.service';
import { tr } from '../common/i18n/translate';
import {
  toChatLogHistorySnake,
  type ChatLogHistorySnake,
} from './chat-snake-mapper';

export async function recordUsage(
  prisma: PrismaService,
  scope: { oid: number; uid: number },
  chatId: number,
  rid: number,
): Promise<ChatLogHistorySnake> {
  const record = await prisma.chatRecord.findFirst({
    where: {
      id: rid,
      chatId,
      oid: scope.oid,
      OR: [{ createBy: scope.uid }, { createBy: null }],
    },
    include: {
      logs: {
        where: { operate: { not: 'GENERATE_RECOMMENDED_QUESTIONS' } },
        orderBy: { startedAt: 'asc' },
      },
    },
  });
  if (!record) {
    throw new NotFoundException(tr('chat.record_not_found', { id: rid }));
  }
  return toChatLogHistorySnake(record, record.logs, { lightSteps: true });
}
