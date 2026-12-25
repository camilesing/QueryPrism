// InterruptedRecordRecovery spec — the startup sweep for records stranded by
// a process death mid-pipeline. A jest.fn() bag stands in for Prisma — see
// src/testing/prisma-mock.ts.
import { asPrisma, createPrismaMock } from '../testing/prisma-mock';
import { InterruptedRecordRecovery } from './record-finish';

function makeRecovery() {
  const prisma = createPrismaMock({
    chatRecord: ['findMany', 'update'],
    chatLog: ['updateMany'],
  });
  return {
    prisma,
    recovery: new InterruptedRecordRecovery(asPrisma(prisma)),
  };
}

describe('InterruptedRecordRecovery (onApplicationBootstrap)', () => {
  it('writes nothing when no record is stranded', async () => {
    const { prisma, recovery } = makeRecovery();
    prisma.chatRecord.findMany.mockResolvedValue([]);

    await recovery.onApplicationBootstrap();

    expect(prisma.chatRecord.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.chatRecord.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('sweeps only finish:false rows that are not waiting on the user', async () => {
    const { prisma, recovery } = makeRecovery();
    prisma.chatRecord.findMany.mockResolvedValue([]);

    await recovery.onApplicationBootstrap();

    // A pending clarify is a normal pause, not an orphan. clarifyStatus is
    // nullable and `{ not: 'pending' }` alone skips NULLs — deaths BEFORE any
    // clarify need their own arm.
    expect(prisma.chatRecord.findMany.mock.calls[0][0]).toEqual({
      where: {
        finish: false,
        OR: [{ clarifyStatus: null }, { clarifyStatus: { not: 'pending' } }],
      },
      select: { id: true },
    });
  });

  it('marks every stranded record failed and errors its open ChatLog rows', async () => {
    const { prisma, recovery } = makeRecovery();
    prisma.chatRecord.findMany.mockResolvedValue([{ id: 4 }, { id: 9 }]);

    await recovery.onApplicationBootstrap();

    // one transaction per orphan, the record and its open logs together
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    for (const [writes] of prisma.$transaction.mock.calls) {
      expect(writes).toHaveLength(2);
    }
    for (const id of [4, 9]) {
      expect(prisma.chatRecord.update).toHaveBeenCalledWith({
        where: { id },
        data: { finish: true, error: expect.stringContaining('interrupted') },
      });
      expect(prisma.chatLog.updateMany).toHaveBeenCalledWith({
        where: { chatRecordId: id, endedAt: null },
        data: { error: true, endedAt: expect.any(Date) },
      });
    }
  });
});
