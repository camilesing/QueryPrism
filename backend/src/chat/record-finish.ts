// Terminal state of a ChatRecord — shared by the chat pipeline
// (ChatService.finishRecord) and the startup sweep for records stranded by a
// process death (InterruptedRecordRecovery).
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { tr } from '../common/i18n/translate';

// Record-level crash (error ≠ null): bulk-mark every not-yet-finished
// ChatLog row of this record errored + endedAt. The success path (null)
// skips it — every step's endLog already fired; endedAt:null leaves the
// triggerLogError'd rows untouched. ONE transaction for both writes: a
// crash between them used to leave the logs errored while the record
// still read finish:false.
export async function finishRecordWrites(
  prisma: PrismaService,
  recordId: number,
  error: string | null,
): Promise<void> {
  // Summary columns for the answer's footer. The frontend gates its
  // "执行详情" entry on `recordId && (duration || totalTokens)`, and both
  // columns were never written, so the entry never rendered — the step
  // list was only reachable through the raw log route. duration = wall
  // clock since the record was created (seconds); totalTokens = the sum of
  // every logged LLM call's totalTokens (local steps log none).
  // Both reads are best-effort: a failure (or a test double without the
  // method) must never keep the terminal state itself from being written.
  let record: { createdAt?: Date | null } | null = null;
  let logs: Array<{ tokenUsage: unknown }> = [];
  try {
    record = await prisma.chatRecord.findUnique({
      where: { id: recordId },
      select: { createdAt: true },
    });
  } catch {
    record = null;
  }
  try {
    logs = await prisma.chatLog.findMany({
      where: { chatRecordId: recordId },
      select: { tokenUsage: true },
    });
  } catch {
    logs = [];
  }
  const totalTokens = logs.reduce((sum, row) => {
    const usage = row?.tokenUsage as { totalTokens?: unknown } | null;
    const n = typeof usage?.totalTokens === 'number' ? usage.totalTokens : 0;
    return sum + (Number.isFinite(n) ? n : 0);
  }, 0);
  const summary = {
    ...(record?.createdAt
      ? {
          duration: Math.max(
            0,
            Math.round((Date.now() - record.createdAt.getTime()) / 1000),
          ),
        }
      : {}),
    ...(totalTokens > 0 ? { totalTokens } : {}),
  };
  const finish = prisma.chatRecord.update({
    where: { id: recordId },
    data: { finish: true, error, ...summary },
  });
  const writes =
    error === null
      ? [finish]
      : [
          prisma.chatLog.updateMany({
            where: { chatRecordId: recordId, endedAt: null },
            data: { error: true, endedAt: new Date() },
          }),
          finish,
        ];
  await prisma.$transaction(writes);
}

/**
 * Startup recovery for records whose pipeline died with the process
 * (crash / kill / dev-server restart): finishRecord never ran, so the row
 * sits at finish:false with error:null forever and the frontend renders a
 * card with no chart and no message. Mark them failed here through the same
 * finishRecordWrites, so the open ChatLog rows are errored in the same
 * transaction. A record waiting on the user (clarifyStatus = pending) is a
 * normal pause, not an orphan — left untouched.
 * Known limits: (1) the message is translated in DEFAULT_LANGUAGE — there
 * is no request context at bootstrap; (2) single-instance only: a second
 * instance starting up would mark the first instance's in-flight records.
 */
@Injectable()
export class InterruptedRecordRecovery implements OnApplicationBootstrap {
  private readonly logger = new Logger(InterruptedRecordRecovery.name);

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    const orphans = await this.prisma.chatRecord.findMany({
      where: {
        finish: false,
        // clarifyStatus is nullable: `{ not: 'pending' }` alone skips NULLs,
        // which are deaths BEFORE any clarify — match them explicitly.
        OR: [{ clarifyStatus: null }, { clarifyStatus: { not: 'pending' } }],
      },
      select: { id: true },
    });
    if (orphans.length === 0) return;
    const reason = tr('chat.record_interrupted');
    for (const { id } of orphans) {
      await finishRecordWrites(this.prisma, id, reason);
    }
    this.logger.warn(
      `Marked ${orphans.length} interrupted chat record(s) as failed`,
    );
  }
}

/** Terminal state for a stream the client abandoned (stop button, closed
 *  tab, dropped network): the SSE loop stops consuming the generator, the
 *  pipeline's cleanup never reaches finishRecord, and the row used to sit
 *  at finish:false forever (an empty card on reload). A record waiting on
 *  the user (clarify pending) is a normal pause and is left alone. */
export async function markInterruptedIfUnfinished(
  prisma: PrismaService,
  recordId: number,
): Promise<void> {
  const record = await prisma.chatRecord.findUnique({
    where: { id: recordId },
    select: { finish: true, clarifyStatus: true },
  });
  if (!record || record.finish || record.clarifyStatus === 'pending') {
    return;
  }
  await finishRecordWrites(prisma, recordId, tr('chat.record_stopped'));
}
