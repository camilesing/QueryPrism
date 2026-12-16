// ChatService spec — the clarify gate: defensive payload parsers and
// resumeClarified validation edges.
// The LLM generators are faked as async-iterables and every dependency is
// a jest.fn() bag — see src/testing/chat-service-harness.ts. Assertions cover
// BOTH the yielded SSE event sequence AND the ChatRecord/ChatLog persistence
// side-effects; every call runs inside a request context via run(oid, fn).
// Sibling files, one per pipeline stage: chat.service.sql / .clarify /
// .permission-audit / .chart-analysis / .records-errors .spec.ts.
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { QuotaExceededError } from '../quota/quota.service';
import { collect } from '../testing/async-iterable';
import { runAs as run } from '../testing/request-context';
import {
  happyMocks,
  makeService,
  pendingClarifyRecord,
  types,
} from '../testing/chat-service-harness';

describe('ChatService clarify payload defensive parsers (module-level)', () => {
  // clarifyCandidates: null / array / non-object payloads degrade to "no
  // candidates", so table picks are rejected as invalid instead of throwing.
  it.each([
    ['null payload', null],
    ['array payload', [1, 2]],
    ['candidates not an array', { candidates: 'nope' }],
    ['no candidates key', { max_select: 3 }],
  ])(
    'rejects table picks when the clarify payload is corrupt (%s)',
    async (_label, clarify) => {
      const m = makeService();
      happyMocks(m);
      m.prisma.chatRecord.findFirst.mockResolvedValue({
        ...pendingClarifyRecord(),
        clarify,
      });

      // Supplement text keeps the "answer required" guard quiet so the invalid
      // TABLE PICK is what gets rejected.
      await expect(
        run(1, () =>
          collect(
            m.service.resumeClarified(100, {
              tableIds: [1],
              text: '说明',
              round: 1,
            }),
          ),
        ),
      ).rejects.toThrow('所选表不在澄清候选列表中');
      // Rejected before the claim — nothing persisted.
      expect(m.prisma.chatRecord.updateMany).not.toHaveBeenCalled();
    },
  );

  it('skips corrupt candidate entries and keeps the well-formed one', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      ...pendingClarifyRecord(),
      clarify: {
        round: 1,
        max_select: 3,
        candidates: [
          null,
          42,
          'users',
          [],
          { table_id: '1', table_name: 'users' }, // id not a number → dropped
          { table_id: 2 }, // name missing → dropped
          { table_name: 'orders' }, // id missing → dropped
          { table_id: 9, table_name: 'real' }, // the one valid entry
        ],
      },
    });
    // The datasource must still have table 9 checked (stale-pick guard).
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tables: [{ id: 9, tableName: 'real', checked: true, fields: [] }],
    });

    await run(1, () =>
      collect(m.service.resumeClarified(100, { tableIds: [9], round: 1 })),
    );

    // Only id 9 survived parsing, so the pick is valid and the resume runs.
    expect(m.prisma.chatRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clarifyAnswer: expect.objectContaining({ table_ids: [9] }),
        }),
      }),
    );
    expect(m.aiQuestionService.buildSqlContext).toHaveBeenCalledWith(
      expect.objectContaining({ tableIds: [9] }),
    );
  });

  // clarifyMaxSelect: a corrupt/legacy max_select degrades to null → no cap.
  it.each([
    ['zero', 0],
    ['negative', -2],
    ['non-integer string', 'many'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])(
    'treats max_select=%s as absent (no cap enforced)',
    async (_label, maxSelect) => {
      const m = makeService();
      happyMocks(m);
      m.prisma.chatRecord.findFirst.mockResolvedValue({
        ...pendingClarifyRecord(),
        clarify: {
          round: 1,
          max_select: maxSelect as number,
          candidates: [
            { table_id: 1, table_name: 'users', comment: '' },
            { table_id: 2, table_name: 'orders', comment: '' },
          ],
        },
      });
      // Both picked tables must exist + be checked (stale-pick guard).
      m.datasourceService.findOne.mockResolvedValue({
        id: 1,
        name: 'main',
        type: 'sqlite',
        tables: [
          { id: 1, tableName: 'users', checked: true, fields: [] },
          { id: 2, tableName: 'orders', checked: true, fields: [] },
        ],
      });

      // Both picks would exceed a numeric cap of 1, but the corrupt value means
      // no cap → the resume proceeds instead of 400ing.
      await run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1, 2], round: 1 })),
      );

      expect(m.prisma.chatRecord.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ clarifyStatus: 'answered' }),
        }),
      );
    },
  );

  it('floor()s a fractional max_select before enforcing it', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      ...pendingClarifyRecord(),
      clarify: {
        round: 1,
        max_select: 1.9,
        candidates: [
          { table_id: 1, table_name: 'users', comment: '' },
          { table_id: 2, table_name: 'orders', comment: '' },
        ],
      },
    });

    // floor(1.9) = 1 → two picks are over the cap.
    await expect(
      run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1, 2], round: 1 })),
      ),
    ).rejects.toThrow('最多只能选择 1 张表');
  });

  // clarifyAnswerTexts: corrupt `texts` entries are dropped, whitespace-only
  // strings discarded, and a legacy single `text` used when texts is empty.
  it('filters non-string/blank prior texts and accumulates the new answer text', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      ...pendingClarifyRecord(),
      clarifyAnswer: { texts: [42, '   ', '上一轮说明'] },
    });

    await run(1, () =>
      collect(m.service.resumeClarified(100, { text: '这一轮', round: 1 })),
    );

    expect(m.prisma.chatRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clarifyAnswer: expect.objectContaining({
            text: '这一轮',
            texts: ['上一轮说明', '这一轮'],
            // no picks → table_ids/table_names omitted
            table_ids: undefined,
            table_names: undefined,
            skip: undefined,
          }),
        }),
      }),
    );
  });

  it('falls back to the legacy single text and drops it when blank', async () => {
    const m = makeService();
    happyMocks(m);
    // Legacy row shape: only `text` (whitespace → no prior texts at all).
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      ...pendingClarifyRecord(),
      clarifyAnswer: { text: '   ' },
    });

    await run(1, () =>
      collect(m.service.resumeClarified(100, { text: '说明', round: 1 })),
    );

    expect(m.prisma.chatRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clarifyAnswer: expect.objectContaining({ texts: ['说明'] }),
        }),
      }),
    );
  });
});

describe('ChatService resumeClarified validation edges', () => {
  it('404s when the record does not exist', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () => collect(m.service.resumeClarified(999, { skip: true }))),
    ).rejects.toThrow(NotFoundException);
  });

  it('400s when the record is no longer pending', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      ...pendingClarifyRecord(),
      clarifyStatus: 'answered',
    });
    await expect(
      run(1, () => collect(m.service.resumeClarified(100, { tableIds: [1] }))),
    ).rejects.toThrow(BadRequestException);
    expect(m.prisma.chatRecord.updateMany).not.toHaveBeenCalled();
  });

  it('400s when the answer carries neither picks, text nor skip', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    await expect(
      run(1, () => collect(m.service.resumeClarified(100, {}))),
    ).rejects.toThrow('请选择候选表、填写补充说明，或选择跳过');
  });

  it('400s when every picked table is outside the offered pool', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    await expect(
      run(1, () =>
        collect(
          m.service.resumeClarified(100, {
            tableIds: [77, 88],
            text: '说明',
            round: 1,
          }),
        ),
      ),
    ).rejects.toThrow('所选表不在澄清候选列表中');
  });

  it('404s when the owning chat disappeared', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.prisma.chat.findFirst.mockResolvedValue(null);
    await expect(
      run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('400s (pre-claim) when picks exist but the chat has no datasource', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: null,
    });
    await expect(
      run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
      ),
    ).rejects.toThrow('请先选择数据源');
    expect(m.prisma.chatRecord.updateMany).not.toHaveBeenCalled();
  });

  it('400s (pre-claim) on a stale pick the datasource no longer has checked', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      // table 1 exists but is unchecked (a sync unchecked it after the pause)
      tables: [{ id: 1, tableName: 'users', checked: false, fields: [] }],
    });
    await expect(
      run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
      ),
    ).rejects.toThrow('所选表不在澄清候选列表中');
    expect(m.prisma.chatRecord.updateMany).not.toHaveBeenCalled();
  });

  it('rejects with the localized quota message when the budget is spent', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    m.quota.assertUnderBudget.mockRejectedValue(new QuotaExceededError(500));
    await expect(
      run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
      ),
    ).rejects.toThrow('500 字');
    // Rejected before the claim → the record stays pending and retryable.
    expect(m.prisma.chatRecord.updateMany).not.toHaveBeenCalled();
  });

  it('re-throws non-quota budget check failures untouched', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.quota.currentSubject.mockReturnValue({ type: 'user', id: 7 });
    m.quota.assertUnderBudget.mockRejectedValue(new Error('quota db down'));
    await expect(
      run(1, () =>
        collect(m.service.resumeClarified(100, { tableIds: [1], round: 1 })),
      ),
    ).rejects.toThrow('quota db down');
  });

  it('a skip answer on a datasource-less chat fails after the claim', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.prisma.chat.findFirst.mockResolvedValue({
      id: 1,
      oid: 1,
      datasourceId: null,
      origin: null,
    });

    const events = await run(1, () =>
      collect(m.service.resumeClarified(100, { skip: true, round: 1 })),
    );

    // skip → no picks → the stale-pick guard is bypassed, the claim happens,
    // then the stream fails with datasourceRequired.
    expect(m.prisma.chatRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ clarifyStatus: 'skipped' }),
      }),
    );
    expect(types(events)).toBe('id,error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '请先选择数据源',
    );
  });

  it('fails with unsupportedEngine when the bound datasource type has no engine', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'mongodb',
      tables: [{ id: 1, tableName: 'users', checked: true, fields: [] }],
    });

    const events = await run(1, () =>
      collect(m.service.resumeClarified(100, { skip: true, round: 1 })),
    );

    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      '不支持的数据源类型',
    );
    expect(types(events)).toBe('id,error,finish');
  });

  it('contains a mid-stream failure: error + finish + record marked failed', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue(pendingClarifyRecord(1));
    m.datasourceService.findOne.mockRejectedValue(new Error('ds down'));

    const events = await run(1, () =>
      collect(m.service.resumeClarified(100, { skip: true, round: 1 })),
    );

    expect(types(events)).toBe('id,error,finish');
    expect(events.find((e) => e.type === 'error')!.data.content).toBe(
      'ds down',
    );
    expect(m.prisma.chatRecord.update).toHaveBeenCalledWith({
      where: { id: 100 },
      data: { finish: true, error: 'ds down' },
    });
  });

  // Multi-round option pool: ids from the previous round's candidate list are
  // re-offered, but only when they resolve to a CHECKED table that is not
  // already in this round's pool (by id or by name).
  it('drops prior-round candidates that are missing, unchecked, or name-duplicates', async () => {
    const m = makeService();
    happyMocks(m);
    m.prisma.chatRecord.findFirst.mockResolvedValue({
      ...pendingClarifyRecord(1),
      clarify: {
        round: 1,
        max_select: 3,
        // 1 = already in this run's pool; 2 = unchecked; 3 = duplicate name of
        // a pool table; 77 = not in the datasource at all.
        candidates: [
          { table_id: 1, table_name: 'users', comment: '' },
          { table_id: 2, table_name: 'logs', comment: '' },
          { table_id: 3, table_name: 'users', comment: '' },
          { table_id: 77, table_name: 'ghost', comment: '' },
        ],
      },
    });
    m.datasourceService.findOne.mockResolvedValue({
      id: 1,
      name: 'main',
      type: 'sqlite',
      tableRelation: [],
      tables: [
        { id: 1, tableName: 'users', checked: true, fields: [] },
        { id: 2, tableName: 'logs', checked: false, fields: [] },
        { id: 3, tableName: 'users', checked: true, fields: [] },
      ],
    });

    // Text-only answer: no forced picks, so the run must complete normally
    // even though every prior candidate was filtered out of the option pool.
    const events = await run(1, () =>
      collect(m.service.resumeClarified(100, { text: '查用户', round: 1 })),
    );

    expect(types(events)).toContain('finish');
    expect(types(events)).not.toContain('clarify');
  });
});
