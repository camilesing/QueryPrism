import { BadRequestException, NotFoundException } from '@nestjs/common';
import { isNonRetryableSqlError } from './sql-exec-error';

/** A driver-like error: a message plus its own enumerable properties
 *  (`code` / `errno` / `sqlState`), the way mysql2 / pg / better-sqlite3
 *  reject. */
function dbError(message: string, props: Record<string, unknown>): Error {
  return Object.assign(new Error(message), props);
}

describe('isNonRetryableSqlError', () => {
  it('node / network failures the LLM cannot fix', () => {
    for (const code of [
      'ECONNREFUSED',
      'ENOTFOUND',
      'ETIMEDOUT',
      'ECONNRESET',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'EPIPE',
      'EAI_AGAIN',
    ]) {
      expect(isNonRetryableSqlError(dbError(`connect ${code}`, { code }))).toBe(
        true,
      );
    }
  });

  it('MySQL connection / login / capacity errors', () => {
    for (const code of [
      'PROTOCOL_CONNECTION_LOST',
      'ER_ACCESS_DENIED_ERROR',
      'ER_DBACCESS_DENIED_ERROR',
      'ER_CON_COUNT_ERROR',
      'ER_BAD_DB_ERROR',
      'ER_SERVER_SHUTDOWN',
      'ER_ACCOUNT_HAS_BEEN_LOCKED',
      'ER_NOT_SUPPORTED_AUTH_MODE',
      // handshake / auth-switch failures carry no SQLSTATE
      'HANDSHAKE_NO_SSL_SUPPORT',
      'HANDSHAKE_SSL_ERROR',
      'HANDSHAKE_UNKNOWN_ERROR',
      'AUTH_SWITCH_PLUGIN_ERROR',
      'MYSQL_CLEAR_PASSWORD_NOT_ENABLED',
    ]) {
      expect(isNonRetryableSqlError(dbError(code, { code, errno: 1045 }))).toBe(
        true,
      );
    }
  });

  it('SQLite busy / cannot-open / io / corrupt errors, base and extended codes', () => {
    for (const code of [
      // better-sqlite3 reports the EXTENDED result code
      'SQLITE_BUSY',
      'SQLITE_BUSY_RECOVERY',
      'SQLITE_CANTOPEN',
      'SQLITE_CANTOPEN_ISDIR',
      'SQLITE_NOMEM',
      'SQLITE_PERM',
      'SQLITE_AUTH',
      'SQLITE_IOERR_READ',
      'SQLITE_CORRUPT',
      'SQLITE_CORRUPT_VTAB',
    ]) {
      expect(isNonRetryableSqlError(dbError(code, { code }))).toBe(true);
    }
  });

  it('SQLSTATE connection / auth / unknown-database / too-many-connections', () => {
    expect(
      isNonRetryableSqlError(
        dbError('password authentication failed', { code: '28P01' }),
      ),
    ).toBe(true);
    expect(
      isNonRetryableSqlError(dbError('db does not exist', { code: '3D000' })),
    ).toBe(true);
    // the comparison is case-insensitive
    expect(
      isNonRetryableSqlError(dbError('db does not exist', { code: '3d000' })),
    ).toBe(true);
    expect(
      isNonRetryableSqlError(
        dbError('too many connections', { code: '53300' }),
      ),
    ).toBe(true);
    expect(
      isNonRetryableSqlError(
        dbError('communication link failure', { code: '08S01' }),
      ),
    ).toBe(true);
    // mysql2 reports the SQLSTATE separately from its string code
    expect(
      isNonRetryableSqlError(
        dbError('access denied', { code: 'SOMETHING_NEW', sqlState: '28000' }),
      ),
    ).toBe(true);
    expect(
      isNonRetryableSqlError(dbError('access denied', { sqlstate: '08004' })),
    ).toBe(true);
  });

  it('operator intervention (SQLSTATE class 57) except the statement timeout', () => {
    expect(
      isNonRetryableSqlError(dbError('admin shutdown', { code: '57P01' })),
    ).toBe(true);
    expect(
      isNonRetryableSqlError(
        dbError('operator intervention', { code: '57000' }),
      ),
    ).toBe(true);
    // 57014 = canceling statement due to statement timeout: the model CAN
    // simplify the query, so it must stay retryable.
    expect(
      isNonRetryableSqlError(
        dbError('canceling statement due to statement timeout', {
          code: '57014',
        }),
      ),
    ).toBe(false);
  });

  it('ordinary SQL errors stay retryable', () => {
    expect(
      isNonRetryableSqlError(
        dbError('column "amt" does not exist', { code: '42703' }),
      ),
    ).toBe(false);
    expect(
      isNonRetryableSqlError(
        dbError('relation "usr" does not exist', { code: '42P01' }),
      ),
    ).toBe(false);
    expect(
      isNonRetryableSqlError(dbError('out of memory', { code: '53200' })),
    ).toBe(false);
    expect(
      isNonRetryableSqlError(
        dbError('You have an error in your SQL syntax', {
          code: 'ER_PARSE_ERROR',
          sqlState: '42000',
        }),
      ),
    ).toBe(false);
    expect(
      isNonRetryableSqlError(
        dbError('no such table: users', { code: 'SQLITE_ERROR' }),
      ),
    ).toBe(false);
  });

  it('an error with a retryable code is judged by the code, never by its text', () => {
    // a data value echoed by the database must not trip the message fallback
    expect(
      isNonRetryableSqlError(
        dbError('invalid input syntax: connection refused', { code: '22P02' }),
      ),
    ).toBe(false);
    // a SQLSTATE without any code also switches the text fallback off
    expect(
      isNonRetryableSqlError(
        dbError('too many connections', { errno: 99999, sqlState: '42000' }),
      ),
    ).toBe(false);
  });

  it('an empty or non-string code property counts as absent', () => {
    // mysql2 sets sqlState: '' when the server sends no SQLSTATE
    expect(
      isNonRetryableSqlError(dbError('connection refused', { code: '' })),
    ).toBe(true);
    expect(
      isNonRetryableSqlError(dbError('connection refused', { sqlState: '' })),
    ).toBe(true);
    // a numeric code counts as absent too: no TypeError, and the text
    // fallback applies
    expect(
      isNonRetryableSqlError(dbError('connection refused', { code: 1045 })),
    ).toBe(true);
  });

  it('falls back to the message only for errors without a code or sqlState', () => {
    expect(
      isNonRetryableSqlError(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
    ).toBe(true);
    expect(isNonRetryableSqlError('connection refused')).toBe(true);
    expect(
      isNonRetryableSqlError(
        'Lost connection to MySQL server at reading initial communication packet',
      ),
    ).toBe(true);
    // pg reports a refused SSL handshake as a plain Error without any code
    expect(
      isNonRetryableSqlError(
        new Error('The server does not support SSL connections'),
      ),
    ).toBe(true);
    expect(
      isNonRetryableSqlError(
        new Error('There was an error establishing an SSL connection'),
      ),
    ).toBe(true);
    expect(isNonRetryableSqlError('raw string failure')).toBe(false);
  });

  it('unknown and missing errors are retryable', () => {
    expect(
      isNonRetryableSqlError(
        dbError('something new', { code: 'ER_SOMETHING_NEW' }),
      ),
    ).toBe(false);
    expect(isNonRetryableSqlError(new Error('boom'))).toBe(false);
    expect(isNonRetryableSqlError({})).toBe(false);
    expect(isNonRetryableSqlError(null)).toBe(false);
    expect(isNonRetryableSqlError(undefined)).toBe(false);
  });

  it('an HttpException thrown by the execSql funnel is never retryable', () => {
    // raised before any driver is reached: the datasource lookup
    // (NotFound / Unauthorized) and the funnel's own safety validation —
    // no SQL rewrite can fix those
    expect(
      isNonRetryableSqlError(new NotFoundException('datasource gone')),
    ).toBe(true);
    expect(
      isNonRetryableSqlError(new BadRequestException('仅允许查询语句')),
    ).toBe(true);
  });
});
