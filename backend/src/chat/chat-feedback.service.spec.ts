import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { RequestContext } from '../common/context/request-context';
import { ChatFeedbackService } from './chat-feedback.service';
import { asPrisma, createPrismaMock } from '../testing/prisma-mock';

const USER = { id: 7, account: 'ada', oid: 3, language: 'en' };

function makeService(
  rows: Array<{ uid: number; rating: number; comment: string | null }> = [],
) {
  const prisma = createPrismaMock({
    chatRecord: ['findFirst'],
    chatFeedback: ['upsert', 'deleteMany', 'findMany'],
  });
  prisma.chatRecord.findFirst.mockResolvedValue({ id: 100 });
  prisma.chatFeedback.upsert.mockResolvedValue({});
  prisma.chatFeedback.deleteMany.mockResolvedValue({ count: 1 });
  prisma.chatFeedback.findMany.mockResolvedValue(rows);
  return { prisma, service: new ChatFeedbackService(asPrisma(prisma)) };
}

describe('ChatFeedbackService (item 19)', () => {
  let spy: jest.SpyInstance;
  afterEach(() => spy.mockRestore());

  function as(user = USER) {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(user);
  }

  it('submits an up vote scoped to the caller and returns the view', async () => {
    as();
    const { prisma, service } = makeService([
      { uid: 7, rating: 1, comment: null },
    ]);
    const view = await service.submit(100, {
      rating: 1,
      comment: 'stale text',
    });
    // the record is looked up under the chat read rule: oid + own (or legacy)
    expect(prisma.chatRecord.findFirst).toHaveBeenCalledWith({
      where: { id: 100, oid: 3, OR: [{ createBy: 7 }, { createBy: null }] },
      select: { id: true },
    });
    expect(prisma.chatFeedback.upsert).toHaveBeenCalledWith({
      where: { oid_recordId_uid: { oid: 3, recordId: 100, uid: 7 } },
      // an up vote never keeps a comment
      create: { oid: 3, recordId: 100, uid: 7, rating: 1, comment: null },
      update: { rating: 1, comment: null },
    });
    expect(view).toEqual({
      up: 1,
      down: 0,
      mine: { rating: 1, comment: null },
    });
  });

  it('a down vote keeps its comment and the counts come from the rows', async () => {
    as();
    const { prisma, service } = makeService([
      { uid: 9, rating: 1, comment: null },
      { uid: 7, rating: -1, comment: 'wrong join' },
      { uid: 8, rating: -1, comment: null },
    ]);
    const view = await service.submit(100, {
      rating: -1,
      comment: '  wrong join ',
    });
    expect(prisma.chatFeedback.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ rating: -1, comment: 'wrong join' }),
        update: { rating: -1, comment: 'wrong join' },
      }),
    );
    expect(view).toEqual({
      up: 1,
      down: 2,
      mine: { rating: -1, comment: 'wrong join' },
    });
  });

  it('a duplicate submit upserts the same key (no second row) and the latest verdict wins', async () => {
    as();
    const { prisma, service } = makeService([
      { uid: 7, rating: -1, comment: 'nope' },
    ]);
    await service.submit(100, { rating: 1 });
    await service.submit(100, { rating: -1, comment: 'nope' });
    expect(prisma.chatFeedback.upsert).toHaveBeenCalledTimes(2);
    const keys = prisma.chatFeedback.upsert.mock.calls.map(
      (c: Array<{ where: unknown }>) => JSON.stringify(c[0].where),
    );
    expect(keys[0]).toBe(keys[1]);
    expect(prisma.chatFeedback.upsert.mock.calls[1][0].update).toEqual({
      rating: -1,
      comment: 'nope',
    });
    // the view reflects one row per user, not two
    expect(await service.view(100)).toEqual({
      up: 0,
      down: 1,
      mine: { rating: -1, comment: 'nope' },
    });
  });

  it('remove deletes only the caller row and is a no-op when nothing was voted', async () => {
    as();
    const { prisma, service } = makeService([]);
    const view = await service.remove(100);
    expect(prisma.chatFeedback.deleteMany).toHaveBeenCalledWith({
      where: { oid: 3, recordId: 100, uid: 7 },
    });
    expect(view).toEqual({ up: 0, down: 0, mine: null });
  });

  it('a record of another workspace (or another user) is a 404, never a hint', async () => {
    as();
    const { prisma, service } = makeService();
    prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(service.submit(100, { rating: 1 })).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.view(100)).rejects.toThrow(NotFoundException);
    await expect(service.remove(100)).rejects.toThrow(NotFoundException);
    expect(prisma.chatFeedback.upsert).not.toHaveBeenCalled();
    expect(prisma.chatFeedback.findMany).not.toHaveBeenCalled();
  });

  it('viewsForRecords reads every record in ONE grouped query, scoped to the caller', async () => {
    as();
    const { prisma, service } = makeService();
    prisma.chatFeedback.findMany.mockResolvedValue([
      { recordId: 100, uid: 7, rating: -1, comment: 'wrong join' },
      { recordId: 100, uid: 9, rating: 1, comment: null },
      { recordId: 101, uid: 8, rating: 1, comment: null },
    ]);
    const views = await service.viewsForRecords([100, 101, 102]);
    expect(prisma.chatFeedback.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.chatFeedback.findMany).toHaveBeenCalledWith({
      where: { oid: 3, recordId: { in: [100, 101, 102] } },
      select: { recordId: true, uid: true, rating: true, comment: true },
    });
    // no per-record ownership lookup: the ids came from the caller's own chat
    expect(prisma.chatRecord.findFirst).not.toHaveBeenCalled();
    expect(views.get(100)).toEqual({
      up: 1,
      down: 1,
      mine: { rating: -1, comment: 'wrong join' },
    });
    expect(views.get(101)).toEqual({ up: 1, down: 0, mine: null });
    // a record without a row is the zero view, not a hole
    expect(views.get(102)).toEqual({ up: 0, down: 0, mine: null });
  });

  it('viewsForRecords with no records is no query, and without a user a 403', async () => {
    as();
    const { prisma, service } = makeService();
    expect((await service.viewsForRecords([])).size).toBe(0);
    expect(prisma.chatFeedback.findMany).not.toHaveBeenCalled();
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(undefined);
    await expect(service.viewsForRecords([100])).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.chatFeedback.findMany).not.toHaveBeenCalled();
  });

  it('without a signed-in user nothing is written', async () => {
    spy = jest.spyOn(RequestContext, 'getUser').mockReturnValue(undefined);
    const { prisma, service } = makeService();
    await expect(service.submit(100, { rating: 1 })).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.chatRecord.findFirst).not.toHaveBeenCalled();
  });
});
