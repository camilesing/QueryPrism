// quota-policy unit tests — subject attribution and budget resolution are
// the security/cost boundary of M7.
import {
  countChars,
  countMessageChars,
  dayKey,
  effectiveSqlHash,
  normalizeSqlForHash,
  pickDailyLimit,
  resolveSubject,
} from './quota-policy';
import type { RequestContextData } from '../common/context/request-context';

describe('resolveSubject', () => {
  it('prefers the assistant header over agent over user', () => {
    const ctx: RequestContextData = {
      user: { id: 7, oid: 1 },
      assistant: {
        id: 42,
        oid: 1,
        type: 4,
        domain: null,
        configuration: null,
        appId: 'a',
      },
      agent: { type: 'mcp_integration', id: 9 },
    };
    expect(resolveSubject(ctx)).toEqual({ type: 'assistant', id: 42 });
  });

  it('attributes MCP traffic to the integration, not the integration user', () => {
    const ctx: RequestContextData = {
      user: { id: 7, oid: 1 },
      agent: { type: 'mcp_integration', id: 9 },
    };
    expect(resolveSubject(ctx)).toEqual({ type: 'mcp_integration', id: 9 });
  });

  it('regression context is exempt', () => {
    const ctx: RequestContextData = {
      user: { id: 1, oid: 1 },
      agent: { type: 'regression' },
    };
    expect(resolveSubject(ctx)).toEqual({ type: 'regression', id: null });
  });

  it('falls back to the plain page user', () => {
    expect(resolveSubject({ user: { id: 7, oid: 1 } })).toEqual({
      type: 'user',
      id: 7,
    });
  });

  it('returns null without any identity', () => {
    expect(resolveSubject(undefined)).toBeNull();
    expect(resolveSubject({})).toBeNull();
  });
});

describe('pickDailyLimit', () => {
  const rows = [
    { subjectType: 'default', subjectId: 0, dailyLimit: 100 },
    { subjectType: 'user', subjectId: 7, dailyLimit: 5 },
  ];

  it('the subject row wins over the default row', () => {
    expect(pickDailyLimit(rows, { type: 'user', id: 7 })).toBe(5);
  });

  it('falls back to the workspace default row', () => {
    expect(pickDailyLimit(rows, { type: 'user', id: 8 })).toBe(100);
    expect(pickDailyLimit(rows, { type: 'mcp_integration', id: 3 })).toBe(100);
  });

  it('null when nothing is configured (unlimited)', () => {
    expect(pickDailyLimit([], { type: 'user', id: 7 })).toBeNull();
  });

  it('regression never resolves a limit', () => {
    expect(pickDailyLimit(rows, { type: 'regression', id: null })).toBeNull();
  });
});

describe('dayKey', () => {
  const CASES: ReadonlyArray<[date: Date, expected: string]> = [
    // end of a local day
    [new Date(2026, 10, 9, 23, 59), '2026-11-09'],
    [new Date(2026, 0, 1), '2026-01-01'],
  ];

  it.each(CASES)(
    'formats the local calendar day: %s → %s',
    (date, expected) => {
      expect(dayKey(date)).toBe(expected);
    },
  );
});

describe('countChars / countMessageChars', () => {
  const CASES: ReadonlyArray<[text: string, expected: number]> = [
    ['', 0],
    ['abc', 3],
    ['你好', 2],
    // An emoji is one character to the user even though JS length is 2.
    ['a😀b', 3],
    // Whitespace/newlines are part of the prompt.
    ['a b\nc', 5],
  ];

  it.each(CASES)(
    'countChars(%j) = %d (code points, not UTF-16 units)',
    (text, expected) => {
      expect(countChars(text)).toBe(expected);
    },
  );

  it('sums every serialized message content', () => {
    expect(
      countMessageChars([
        { content: 'system' },
        { content: '你好' },
        { content: '' },
      ]),
    ).toBe(8);
  });
});

describe('effectiveSqlHash', () => {
  it('collapses whitespace but preserves case (string literals differ)', () => {
    expect(effectiveSqlHash('SELECT 1  FROM t')).toBe(
      effectiveSqlHash(' SELECT 1 FROM t '),
    );
    expect(effectiveSqlHash("SELECT 'A'")).not.toBe(
      effectiveSqlHash("SELECT 'a'"),
    );
  });

  it('different limits produce different keys', () => {
    const a = effectiveSqlHash('SELECT * FROM t LIMIT 10');
    const b = effectiveSqlHash('SELECT * FROM t LIMIT 1000');
    expect(a).not.toBe(b);
  });

  it('normalizeSqlForHash strips nothing but whitespace', () => {
    expect(normalizeSqlForHash(' a\n b\t c ')).toBe('a b c');
  });

  it('keeps whitespace inside quoted literals and identifiers distinct', () => {
    expect(effectiveSqlHash("SELECT * FROM t WHERE name = 'a  b'")).not.toBe(
      effectiveSqlHash("SELECT * FROM t WHERE name = 'a b'"),
    );
    expect(effectiveSqlHash('SELECT * FROM "a  b"')).not.toBe(
      effectiveSqlHash('SELECT * FROM "a b"'),
    );
    expect(effectiveSqlHash('SELECT * FROM `a  b`')).not.toBe(
      effectiveSqlHash('SELECT * FROM `a b`'),
    );
    // A doubled quote stays inside the literal (the following space is too).
    expect(effectiveSqlHash("SELECT 'it''s  ok' FROM t")).not.toBe(
      effectiveSqlHash("SELECT 'it''s ok' FROM t"),
    );
  });
});
