import {
  buildClarifyAnswer,
  buildValueOptions,
  commitClarifyPause,
  confirmedFiltersBlock,
  confirmedFiltersLabel,
  decodeOptionId,
  encodeOptionId,
  expandConfirmedFilters,
  mergeConfirmedValues,
  readValueOptions,
  renderConfirmedFilters,
  tableClarifyPayload,
  valueClarifyPayload,
} from './clarify-pause';
import type { ClarifyOption } from './prompt-rounds';
import type { DomainViolation } from './sql-filter-domain-verify';
import { asPrisma, createPrismaMockWithTx } from '../testing/prisma-mock';

const V: DomainViolation = {
  table: 'users',
  column: 'name',
  literal: 'alicia',
  candidates: ['alice', 'alicia2', 'Bob'],
};
const V2: DomainViolation = {
  table: 'users',
  column: 'name',
  literal: 'alicia',
  candidates: ['alice', 'carol'],
};

describe('clarify-pause · option ids', () => {
  it('encodes table.column + value into a stable url-safe id and back', () => {
    const id = encodeOptionId('users', 'name', "O'Brien/+=");
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encodeOptionId('users', 'name', "O'Brien/+=")).toBe(id);
    expect(decodeOptionId(id)).toEqual({
      id,
      table: 'users',
      column: 'name',
      value: "O'Brien/+=",
    });
  });

  it('decodes to null on malformed ids', () => {
    expect(decodeOptionId('')).toBeNull();
    expect(decodeOptionId('not-base64!!')).toBeNull();
    expect(
      decodeOptionId(Buffer.from('"just a string"').toString('base64')),
    ).toBeNull();
    expect(
      decodeOptionId(Buffer.from('[1,2,3]').toString('base64url')),
    ).toBeNull();
  });
});

describe('clarify-pause · values payload', () => {
  it('offers every violation candidate, de-duplicated by id, capped', () => {
    const p = valueClarifyPayload('q', [V, V2]);
    expect(p.kind).toBe('values');
    expect(p.max_select).toBe(4);
    expect(p.options.map((o) => o.value)).toEqual([
      'alice',
      'alicia2',
      'Bob',
      'carol',
    ]);
    expect(
      p.options.every((o) => o.table === 'users' && o.column === 'name'),
    ).toBe(true);
    expect(buildValueOptions([V], 2)).toHaveLength(2);
    expect(buildValueOptions([{ ...V, candidates: [] }])).toEqual([]);
  });
});

describe('clarify-pause · confirmed filters', () => {
  const offered = valueClarifyPayload('q', [V]).options;

  it('expands only offered ids, keeps pick order, drops duplicates', () => {
    const [alice, alicia2] = offered;
    const out = expandConfirmedFilters(
      [alicia2.id, alice.id, alice.id],
      offered,
    );
    expect(out).toEqual([
      { table: 'users', column: 'name', value: 'alicia2' },
      { table: 'users', column: 'name', value: 'alice' },
    ]);
    expect(expandConfirmedFilters(['forged', ''], offered)).toEqual([]);
    expect(expandConfirmedFilters(undefined, undefined)).toEqual([]);
  });

  it('reads the options of a persisted values payload only', () => {
    expect(readValueOptions({ kind: 'values', options: offered })).toEqual(
      offered,
    );
    expect(
      readValueOptions({ kind: 'tables', candidates: [] }),
    ).toBeUndefined();
    expect(readValueOptions({ kind: 'values', options: [{ id: 1 }] })).toEqual(
      [],
    );
    expect(readValueOptions(null)).toBeUndefined();
  });

  it('renders prompt predicates with quotes doubled and a history label', () => {
    const f = expandConfirmedFilters(
      [encodeOptionId('users', 'name', "O'Brien")],
      [
        {
          id: encodeOptionId('users', 'name', "O'Brien"),
          table: 'users',
          column: 'name',
          value: "O'Brien",
        },
      ],
    );
    expect(renderConfirmedFilters(f)).toBe("users.name = 'O''Brien'");
    expect(confirmedFiltersLabel(f)).toBe("users.name = O'Brien");
    expect(confirmedFiltersBlock([])).toBe('');
    expect(confirmedFiltersBlock(f)).toContain("users.name = 'O''Brien'");
  });
});

describe('clarify-pause · commitClarifyPause', () => {
  it('increments the round and persists the payload with the token in one transaction', async () => {
    // The transaction callback receives its own client (tx).
    const { prisma, tx } = createPrismaMockWithTx(
      {},
      { chatRecord: ['update'] },
    );
    tx.chatRecord.update
      .mockResolvedValueOnce({ clarifyRound: 3 })
      .mockResolvedValueOnce({});
    const out = await commitClarifyPause(asPrisma(prisma), 7, {
      kind: 'values',
      question: 'q',
    });
    expect(out).toEqual({ kind: 'values', question: 'q', round: 3 });
    expect(tx.chatRecord.update).toHaveBeenNthCalledWith(1, {
      where: { id: 7 },
      data: { clarifyRound: { increment: 1 } },
      select: { clarifyRound: true },
    });
    expect(tx.chatRecord.update).toHaveBeenNthCalledWith(2, {
      where: { id: 7 },
      data: { clarify: out, clarifyStatus: 'pending' },
    });
  });
});

describe('clarify-pause · table payload + answer builders', () => {
  const opt = {
    id: 3,
    tableName: 'orders',
    comment: 'orders',
    meaning: '订单',
  } as unknown as ClarifyOption;

  it('tableClarifyPayload renders the classic card and omits empty optional keys', () => {
    expect(tableClarifyPayload('q', [opt], 2)).toEqual({
      question: 'q',
      candidates: [
        {
          table_id: 3,
          table_name: 'orders',
          comment: 'orders',
          meaning: '订单',
        },
      ],
      max_select: 2,
    });
    const full = tableClarifyPayload(
      'q',
      [{ ...opt, meaning: undefined }],
      2,
      'why',
      [3],
    );
    expect(full.candidates[0]).not.toHaveProperty('meaning');
    expect(full).toMatchObject({ reason: 'why', suggested_table_ids: [3] });
  });

  it('buildClarifyAnswer keeps every accumulated piece and omits what is empty', () => {
    expect(
      buildClarifyAnswer({
        tableIds: [3],
        tableName: (id) => `t${id}`,
        text: '',
        accumulatedTexts: ['a', 'b'],
        values: ['orders.status=paid'],
        skip: false,
      }),
    ).toEqual({
      table_ids: [3],
      table_names: ['t3'],
      texts: ['a', 'b'],
      values: ['orders.status=paid'],
    });
    expect(
      buildClarifyAnswer({
        tableIds: [],
        tableName: () => 'x',
        text: '',
        accumulatedTexts: [],
        values: [],
        skip: true,
      }),
    ).toEqual({ skip: true });
  });

  it('mergeConfirmedValues carries earlier rounds and appends this round', () => {
    expect(
      mergeConfirmedValues({ values: ['a.x=1', ''] }, [
        { table: 'a', column: 'y', value: '2' },
      ]),
    ).toEqual(['a.x=1', 'a.y=2']);
    expect(mergeConfirmedValues(null, [])).toEqual([]);
  });
});
