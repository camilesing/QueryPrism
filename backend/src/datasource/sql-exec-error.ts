// sql-exec-error — decides whether a thrown SQL execution error can be fixed
// by the LLM rewriting the SQL (the chat pipeline then retries it with the
// error as feedback) or not (the record fails immediately).
//
// NOT retryable: the database was unreachable, refused the login, does not
// exist, is out of connections, or is being shut down by an operator — a
// rewrite only re-pays the LLM call. Everything else (syntax, unknown column
// or table, statement timeout, …) is retryable, and unknown errors default
// to retry on purpose. An HttpException thrown by the execSql funnel itself
// (a datasource that vanished, a statement the funnel's own validation
// rejected) is never retryable either: no driver was reached.
//
// The connectors throw the driver's error object unchanged, so the decision
// reads `code` (node / mysql2 / better-sqlite3 string code, or pg's SQLSTATE)
// and `sqlState` / `sqlstate`. Only an error carrying NEITHER falls back to
// matching the message text: an error with a retryable code is never
// re-judged by its text, so a data value the database echoed in a message
// cannot trip the fallback.
//
// Known limitation: the classification is heuristic — a connection-class
// error with an unlisted code (for example one a driver reports only as
// message text) still burns the retry rounds.
import { HttpException } from '@nestjs/common';
const NON_RETRYABLE_CODES = new Set([
  // node / net
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EAI_AGAIN',
  // MySQL (mysql2 3.x string codes): connection lost, login refused,
  // unknown database, out of connections, server shutting down
  'PROTOCOL_CONNECTION_LOST',
  'ER_ACCESS_DENIED_ERROR',
  'ER_DBACCESS_DENIED_ERROR',
  'ER_CON_COUNT_ERROR',
  'ER_BAD_DB_ERROR',
  'ER_SERVER_SHUTDOWN',
  'ER_ACCOUNT_HAS_BEEN_LOCKED',
  'ER_NOT_SUPPORTED_AUTH_MODE',
  // MySQL handshake / auth-switch failures — they carry no SQLSTATE, so only
  // a code entry can catch them (e.g. the client requires SSL, the server
  // does not support it)
  'HANDSHAKE_NO_SSL_SUPPORT',
  'HANDSHAKE_SSL_ERROR',
  'HANDSHAKE_UNKNOWN_ERROR',
  'AUTH_SWITCH_PLUGIN_ERROR',
  'MYSQL_CLEAR_PASSWORD_NOT_ENABLED',
  // SQLite (better-sqlite3) — codes with no reachable extended code
  'SQLITE_NOMEM',
  'SQLITE_PERM',
  'SQLITE_AUTH',
]);
/** `code` prefixes. better-sqlite3 reports the EXTENDED result code, so a
 *  locked or unopenable database arrives as e.g. SQLITE_BUSY_RECOVERY or
 *  SQLITE_CANTOPEN_ISDIR — a prefix covers the base and the extended forms. */
const NON_RETRYABLE_CODE_PREFIXES = [
  'SQLITE_BUSY',
  'SQLITE_CANTOPEN',
  'SQLITE_IOERR',
  'SQLITE_CORRUPT',
];
/** SQLSTATE classes (first two characters) the LLM cannot fix: connection
 *  exception, invalid authorization, invalid catalog name. */
const NON_RETRYABLE_SQLSTATE_CLASSES = new Set(['08', '28', '3D']);
/** Single SQLSTATEs outside those classes: too_many_connections. The rest of
 *  class 53 (out of memory, disk full, …) stays retryable — a simpler query
 *  can fix those. */
const NON_RETRYABLE_SQLSTATES = new Set(['53300']);
/** Class 57 = operator intervention, EXCEPT 57014 (statement timeout): the
 *  model can simplify the query, so a timeout must be retried. */
const OPERATOR_INTERVENTION_CLASS = '57';
const RETRYABLE_SQLSTATES = new Set(['57014']);
const NON_RETRYABLE_MESSAGE =
  /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|connection (refused|terminated|closed)|lost connection|server closed the connection|too many connections|password authentication failed|database system is (starting up|shutting down)|admin shutdown|cannot open (the )?(database|file)|support SSL connections|establishing an SSL connection/i;

/** A string property of the error object, or undefined when absent. `''` and
 *  non-string values count as absent: mysql2 writes `sqlState: ''` when the
 *  server sends no SQLSTATE. */
function stringProp(e: unknown, key: string): string | undefined {
  if (e === null || (typeof e !== 'object' && typeof e !== 'function')) {
    return undefined;
  }
  const value = (e as Record<string, unknown>)[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** True when a failed `execSql` cannot be fixed by regenerating the SQL. */
export function isNonRetryableSqlError(e: unknown): boolean {
  // Thrown before any driver is reached (datasource lookup NotFound /
  // Unauthorized, the funnel's own safety BadRequestException).
  if (e instanceof HttpException) return true;
  const code = stringProp(e, 'code');
  // mysql2 reports the SQLSTATE in its own property; pg puts it in `code`.
  const sqlState =
    stringProp(e, 'sqlState') ?? stringProp(e, 'sqlstate') ?? code;
  if (
    code !== undefined &&
    (NON_RETRYABLE_CODES.has(code) ||
      NON_RETRYABLE_CODE_PREFIXES.some((prefix) => code.startsWith(prefix)))
  ) {
    return true;
  }
  if (sqlState !== undefined) {
    const state = sqlState.toUpperCase();
    if (!RETRYABLE_SQLSTATES.has(state)) {
      if (
        NON_RETRYABLE_SQLSTATES.has(state) ||
        NON_RETRYABLE_SQLSTATE_CLASSES.has(state.slice(0, 2)) ||
        state.startsWith(OPERATOR_INTERVENTION_CLASS)
      ) {
        return true;
      }
    }
  }
  if (code === undefined && sqlState === undefined) {
    return NON_RETRYABLE_MESSAGE.test(messageOf(e));
  }
  return false;
}
