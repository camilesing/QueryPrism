/** Answer feedback (item 19): 👍 / 👎 on a chat record, one row per user per
 *  record — a re-submit replaces the earlier verdict, so a duplicate submit
 *  is idempotent (upsert on the (oid, recordId, uid) unique key). Scoped
 *  exactly like the record itself — the caller's workspace + own records
 *  (the rule of getRecordLogHistory); a record of another workspace is a 404,
 *  never a hint. Every call returns the view the FeedbackBar renders: the
 *  caller's own verdict plus the two counts. Lives beside ChatService (eslint
 *  max-lines); the knowledge-gap triage (item 20) reads the same rows. */
import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { RequestContext } from '../common/context/request-context';
import { tr } from '../common/i18n/translate';
import { PrismaService } from '../database/prisma.service';

export interface ChatFeedbackView {
  up: number;
  down: number;
  /** The caller's own verdict; null when they have not voted (any more). */
  mine: { rating: 1 | -1; comment: string | null } | null;
}

@Injectable()
export class ChatFeedbackService {
  constructor(private readonly prisma: PrismaService) {}

  /** The caller's record under the chat read rule (own, or legacy null). */
  private async ownedRecord(rid: number): Promise<void> {
    const user = RequestContext.getUser();
    if (!user) {
      throw new ForbiddenException(tr('chat.no_context_user'));
    }
    const record = await this.prisma.chatRecord.findFirst({
      where: {
        id: rid,
        oid: user.oid,
        OR: [{ createBy: user.id }, { createBy: null }],
      },
      select: { id: true },
    });
    if (!record) {
      throw new NotFoundException(tr('chat.record_not_found', { id: rid }));
    }
  }

  async submit(
    rid: number,
    dto: { rating: 1 | -1; comment?: string },
  ): Promise<ChatFeedbackView> {
    await this.ownedRecord(rid);
    const user = RequestContext.getUser();
    if (!user) {
      throw new ForbiddenException(tr('chat.no_context_user'));
    }
    // An up vote never keeps a stale comment; a down vote may carry one.
    const comment =
      dto.rating === -1 ? (dto.comment ?? '').trim() || null : null;
    await this.prisma.chatFeedback.upsert({
      where: {
        oid_recordId_uid: { oid: user.oid, recordId: rid, uid: user.id },
      },
      create: {
        oid: user.oid,
        recordId: rid,
        uid: user.id,
        rating: dto.rating,
        comment,
      },
      update: { rating: dto.rating, comment },
    });
    return this.view(rid);
  }

  /** Withdraw the caller's verdict (clicking the active button again). */
  async remove(rid: number): Promise<ChatFeedbackView> {
    await this.ownedRecord(rid);
    const user = RequestContext.getUser();
    if (!user) {
      throw new ForbiddenException(tr('chat.no_context_user'));
    }
    await this.prisma.chatFeedback.deleteMany({
      where: { oid: user.oid, recordId: rid, uid: user.id },
    });
    return this.view(rid);
  }

  async view(rid: number): Promise<ChatFeedbackView> {
    await this.ownedRecord(rid);
    const user = RequestContext.getUser();
    if (!user) {
      throw new ForbiddenException(tr('chat.no_context_user'));
    }
    const rows = await this.prisma.chatFeedback.findMany({
      where: { oid: user.oid, recordId: rid },
      select: { uid: true, rating: true, comment: true },
    });
    let up = 0;
    let down = 0;
    let mine: ChatFeedbackView['mine'] = null;
    for (const r of rows) {
      if (r.rating === 1) up += 1;
      else if (r.rating === -1) down += 1;
      if (r.uid === user.id && (r.rating === 1 || r.rating === -1)) {
        mine = { rating: r.rating, comment: r.comment };
      }
    }
    return { up, down, mine };
  }
}
