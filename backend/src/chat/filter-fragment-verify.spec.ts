import {
  verifyFilterFragments,
  type RowFilterFragment,
} from './filter-fragment-verify';

const frag = (table: string, filter: string): RowFilterFragment => ({
  table,
  filter,
});

describe('verifyFilterFragments', () => {
  describe('passing shapes', () => {
    it('accepts the fragment intact in the outer WHERE (mysql)', () => {
      const sql =
        "SELECT u.id FROM `users` u WHERE `u`.`age` > 18 AND u.status = 'A'";
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(`age` > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(true);
      expect(r.failures).toEqual([]);
    });

    it('accepts a bare-column fragment against an aliased table (postgresql)', () => {
      const sql = `SELECT id FROM "users" AS t WHERE t.age > 18 AND t.status = 'A'`;
      const r = verifyFilterFragments(
        sql,
        [frag('users', '("users"."age" > 18)')],
        'PostgreSQL',
      );
      expect(r.ok).toBe(true);
    });

    it('accepts the fragment inside a derived table (sqlite)', () => {
      const sql =
        "SELECT * FROM (SELECT id, age FROM users WHERE age > 18 AND status = 'A') t";
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age > 18)')],
        'SQLite',
      );
      expect(r.ok).toBe(true);
    });

    it('accepts the fragment inside a subquery in the select list (mysql)', () => {
      const sql =
        'SELECT u.id, (SELECT count(*) FROM orders o WHERE o.user_id = u.id AND o.amount > 10) AS cnt FROM users u WHERE u.age > 18';
      const r = verifyFilterFragments(
        sql,
        [frag('orders', '(amount > 10)')],
        'MySQL',
      );
      expect(r.ok).toBe(true);
    });

    it('accepts the fragment inside a CTE body (postgresql)', () => {
      const sql = `WITH recent AS (SELECT id FROM orders WHERE amount > 10 AND region = 'east') SELECT * FROM recent`;
      const r = verifyFilterFragments(
        sql,
        [frag('orders', "amount > 10 AND region = 'east'")],
        'PostgreSQL',
      );
      expect(r.ok).toBe(true);
    });

    it('accepts multi-leaf fragments when every leaf survives', () => {
      const sql =
        "SELECT * FROM users WHERE age > 18 AND status = 'A' AND created_at > '2024-01-01'";
      const r = verifyFilterFragments(
        sql,
        [frag('users', "age > 18 AND status = 'A'")],
        'MySQL',
      );
      expect(r.ok).toBe(true);
    });

    it('accepts a string-escaped fragment value against a numeric literal (mysql)', () => {
      // RowPermissionService escapes values as strings; the merged SQL often
      // keeps them numeric (`age > '18'` vs `age > 18`).
      const sql = 'SELECT * FROM users WHERE `age` > 18';
      const r = verifyFilterFragments(
        sql,
        [frag('users', "(`age` > '18')")],
        'MySQL',
      );
      expect(r.ok).toBe(true);
    });
  });

  describe('rejected shapes', () => {
    it('rejects a deleted fragment', () => {
      const sql = "SELECT * FROM users WHERE status = 'A'";
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
      expect(r.failures[0]).toMatchObject({
        table: 'users',
        reason: 'fragment_missing',
      });
    });

    it('rejects a fragment wrapped in OR', () => {
      const sql = "SELECT * FROM users WHERE status = 'A' OR (users.age > 18)";
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
    });

    it('rejects a fragment demoted to one OR branch of an AND leaf', () => {
      const sql =
        "SELECT * FROM users WHERE status = 'A' AND (vip = 1 OR users.age > 18)";
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
    });

    it('rejects a commented-out fragment', () => {
      const sql = "SELECT * FROM users WHERE status = 'A' /* age > 18 */";
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
    });

    it('rejects a fragment kept only on a dead path (1=0 OR ...)', () => {
      const sql = 'SELECT * FROM users WHERE 1 = 0 OR (users.age > 18)';
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
    });

    it('rejects a fragment hidden in a CASE expression outside WHERE', () => {
      const sql =
        'SELECT CASE WHEN users.age > 18 THEN 1 ELSE 0 END AS adult FROM users';
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
    });

    it('rejects when the table does not appear anywhere (fail closed)', () => {
      const sql = 'SELECT * FROM accounts WHERE balance > 0';
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
      expect(r.failures[0].reason).toBe('table_not_found');
    });

    it('rejects an unparseable fragment (fail closed)', () => {
      const sql = 'SELECT * FROM users WHERE age > 18';
      const r = verifyFilterFragments(
        sql,
        [frag('users', '(age >>>')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
      expect(r.failures[0].reason).toBe('fragment_unparseable');
    });

    it('rejects unparseable SQL outright (fail closed)', () => {
      const r = verifyFilterFragments(
        'SELEC * FORM users',
        [frag('users', '(age > 18)')],
        'MySQL',
      );
      expect(r.ok).toBe(false);
      expect(r.failures[0].reason).toBe('sql_unparseable');
    });

    it('rejects an unknown engine mapping safely', () => {
      // engine is typed, but a caller passing an unsupported value must not
      // silently skip verification — mirror the runtime guard.
      expect.assertions(1);
      const r = verifyFilterFragments(
        'SELECT * FROM users WHERE age > 18',
        [frag('users', '(age > 18)')],
        undefined as unknown as 'MySQL',
      );
      expect(r.ok).toBe(false);
    });
  });

  describe('dialect coverage', () => {
    it.each(['MySQL', 'PostgreSQL', 'SQLite'] as const)(
      '%s: fragment kept verbatim passes',
      (engine) => {
        const quote = engine === 'MySQL' ? '`' : '"';
        const sql = `SELECT id FROM ${quote}users${quote} WHERE age > 18 AND status = 'A'`;
        const r = verifyFilterFragments(
          sql,
          [frag('users', 'age > 18')],
          engine,
        );
        expect(r.ok).toBe(true);
      },
    );

    it.each(['MySQL', 'PostgreSQL', 'SQLite'] as const)(
      '%s: dropped fragment fails',
      (engine) => {
        const quote = engine === 'MySQL' ? '`' : '"';
        const sql = `SELECT id FROM ${quote}users${quote} WHERE status = 'A'`;
        const r = verifyFilterFragments(
          sql,
          [frag('users', 'age > 18')],
          engine,
        );
        expect(r.ok).toBe(false);
      },
    );
  });
});
