// Chat "last activity": the newest record's createdAt, falling back to the
// chat's own createdAt. findAll orders by it and maintainChatLimit evicts by
// it. Chat.updatedAt is NOT activity — it only moves on an explicit
// chat.update (datasource binding, title adoption, rename), so ordering by it
// deleted a busy old conversation before an idle new one (e58d1822).
import type { Prisma } from '@prisma/client';

/** The newest record of a chat — the same relation args for include/select.
 *  The rows come back WHOLE: /chat/list maps each record through
 *  toChatRecordSnake, which needs more than the timestamp. */
export const NEWEST_RECORD = {
  orderBy: { createdAt: 'desc' },
  take: 1,
} satisfies Prisma.ChatRecordFindManyArgs;

export type ChatActivityRow = {
  createdAt: Date;
  records?: Array<{ createdAt: Date }>;
};

/** Milliseconds of the chat's last activity (newest record, else creation). */
export function lastActivity(chat: ChatActivityRow): number {
  return (chat.records?.[0]?.createdAt ?? chat.createdAt).getTime();
}
