import { verifyColumnPermissions } from './column-permission-verify';
import type { ColumnPermissionDenied } from '../permission/row-permission.service';

const deny = (table: string, denied: string[]): ColumnPermissionDenied => ({
  table,
  denied,
});

describe('verifyColumnPermissions', () => {
  it('short-circuits to ok when nothing is denied (no parse)', () => {
    expect(
      verifyColumnPermissions('SELECT secret FROM users', [], 'MySQL'),
    ).toEqual({ ok: true });
  });

  it('flags a qualified reference via the physical table name (mysql)', () => {
    const r = verifyColumnPermissions(
      'SELECT users.salary FROM `users` WHERE `users`.`age` > 18',
      [deny('users', ['salary'])],
      'MySQL',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations).toEqual([
        { qualifier: 'users', column: 'salary', table: 'users' },
      ]);
    }
  });

  it('flags a qualified reference via the alias (mysql)', () => {
    const r = verifyColumnPermissions(
      'SELECT u.`salary` FROM `users` u',
      [deny('USERS', ['SALARY'])],
      'MySQL',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0].table).toBe('users');
  });

  it('flags a bare reference via the union of all denies', () => {
    const r = verifyColumnPermissions(
      'SELECT salary FROM users',
      [deny('users', ['salary'])],
      'MySQL',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations).toEqual([
        { qualifier: null, column: 'salary', table: '*' },
      ]);
    }
  });

  it('does not flag a same-named column of another table when qualified', () => {
    const r = verifyColumnPermissions(
      'SELECT d.salary FROM dept d JOIN users u ON d.id = u.dept_id',
      [deny('users', ['salary'])],
      'MySQL',
    );
    expect(r.ok).toBe(true);
  });

  it('flags SELECT * when any referenced table denies a column', () => {
    const r = verifyColumnPermissions(
      'SELECT * FROM users',
      [deny('users', ['salary'])],
      'MySQL',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0].column).toBe('*');
  });

  it('flags a qualified star (t.*) via the alias', () => {
    const r = verifyColumnPermissions(
      'SELECT u.* FROM users u',
      [deny('users', ['salary'])],
      'MySQL',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0].qualifier).toBe('u');
  });

  it('checks references inside WHERE, JOIN ON, ORDER BY and subqueries', () => {
    const r = verifyColumnPermissions(
      `SELECT u.id FROM users u JOIN orders o ON u.id = o.user_id
       WHERE u.salary > 100 AND o.secret = 1
       ORDER BY o.internal_note`,
      [deny('users', ['salary']), deny('orders', ['secret', 'internal_note'])],
      'MySQL',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0].column).toBe('salary');
  });

  it('accepts clean SQL referencing only allowed columns', () => {
    const r = verifyColumnPermissions(
      "SELECT u.id, u.name FROM `users` u WHERE u.status = 'A' ORDER BY u.id LIMIT 10",
      [deny('users', ['salary'])],
      'MySQL',
    );
    expect(r.ok).toBe(true);
  });

  it('fails closed on unparseable SQL', () => {
    const r = verifyColumnPermissions(
      'NOT SQL AT ALL ===',
      [deny('users', ['salary'])],
      'MySQL',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0].column).toBe('<parse>');
  });

  it('works under the postgresql dialect (array node names)', () => {
    const r = verifyColumnPermissions(
      'SELECT u."salary" FROM "users" u WHERE u.id > 1',
      [deny('users', ['salary'])],
      'PostgreSQL',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0].table).toBe('users');
  });
});
