import { BadRequestException } from '@nestjs/common';
import { resolveResumeTables, type ResumeTablesInput } from './clarify-resume';

const MESSAGES = {
  datasourceRequired: 'datasource required',
  clarifyTablesInvalid: 'invalid tables',
};

/** Datasource tables 1 and 2 are checked, 3 was unselected by a sync. */
function input(over: Partial<ResumeTablesInput> = {}) {
  return {
    wanted: [] as number[],
    valuesPause: false,
    priorAnswer: null,
    datasourceId: 1,
    findOne: jest.fn().mockResolvedValue({
      tables: [
        { id: 1, checked: true },
        { id: 2, checked: true },
        { id: 3, checked: false },
      ],
    }),
    messages: MESSAGES,
    ...over,
  };
}

describe('resolveResumeTables', () => {
  it("a table pause forces this round's picks and carries nothing", async () => {
    const out = await resolveResumeTables(
      input({
        wanted: [2, 1],
        priorAnswer: { table_ids: [1], table_names: ['users'] },
      }),
    );
    expect(out).toEqual({ ids: [2, 1], carried: new Map() });
  });

  it("a values pause carries the earlier round's picks with their names", async () => {
    const out = await resolveResumeTables(
      input({
        valuesPause: true,
        priorAnswer: {
          table_ids: [1, 2],
          table_names: ['users', 'orders'],
          values: ['users.name=alice'],
        },
      }),
    );
    expect(out.ids).toEqual([1, 2]);
    expect(out.carried.get(1)).toBe('users');
    expect(out.carried.get(2)).toBe('orders');
  });

  it('a text-only table answer keeps "latest answer wins" and loads nothing', async () => {
    const o = input({
      priorAnswer: { table_ids: [1], table_names: ['users'] },
    });
    const out = await resolveResumeTables(o);
    expect(out).toEqual({ ids: [], carried: new Map() });
    expect(o.findOne).not.toHaveBeenCalled();
  });

  it('refuses a stale PICK, drops a stale CARRIED table', async () => {
    await expect(
      resolveResumeTables(input({ wanted: [3] })),
    ).rejects.toBeInstanceOf(BadRequestException);
    const out = await resolveResumeTables(
      input({
        valuesPause: true,
        priorAnswer: { table_ids: [1, 3], table_names: ['users', 'gone'] },
      }),
    );
    expect(out).toEqual({ ids: [1], carried: new Map([[1, 'users']]) });
  });

  it('needs a datasource for a pick; carried ones just stay unverified', async () => {
    await expect(
      resolveResumeTables(input({ wanted: [1], datasourceId: null })),
    ).rejects.toBeInstanceOf(BadRequestException);
    const o = input({
      valuesPause: true,
      datasourceId: null,
      priorAnswer: { table_ids: [9], table_names: ['x'] },
    });
    const out = await resolveResumeTables(o);
    expect(out.ids).toEqual([9]);
    expect(o.findOne).not.toHaveBeenCalled();
  });
});
