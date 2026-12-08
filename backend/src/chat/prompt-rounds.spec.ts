import { clarifyAnswerValues, userRoundContent } from './prompt-rounds';

describe('prompt-rounds · values clarify (item 18)', () => {
  it('clarifyAnswerValues reads the picked values of every round', () => {
    expect(
      clarifyAnswerValues({ values: ['users.name=alice', '', 3] }),
    ).toEqual(['users.name=alice']);
    expect(clarifyAnswerValues({ text: 'x' })).toEqual([]);
    expect(clarifyAnswerValues(null)).toEqual([]);
    expect(clarifyAnswerValues(['users.name=alice'])).toEqual([]);
  });

  it('userRoundContent lists the confirmed filters after the table names', () => {
    expect(
      userRoundContent({
        question: '查一下',
        clarifyAnswer: {
          table_names: ['users'],
          values: ['users.name=alice'],
        },
      }),
    ).toBe('查一下（涉及表：users；已确认筛选条件：users.name=alice）');
    // a table-only answer renders exactly as before the values pause existed
    expect(
      userRoundContent({
        question: '查一下',
        clarifyAnswer: { table_names: ['users'] },
      }),
    ).toBe('查一下（涉及表：users）');
    expect(userRoundContent({ question: '查一下', clarifyAnswer: null })).toBe(
      '查一下',
    );
  });
});
