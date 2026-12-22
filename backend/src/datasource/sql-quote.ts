// Identifier quoting for the probe statements built over synced metadata —
// the relation-suggestion containment probe (table-relation-suggest.ts) and
// the all-NULL count (semantic/semantic-proposal.ts). MySQL takes backticks,
// everything else (PostgreSQL, SQLite, Excel's DuckDB) ANSI double quotes,
// internal quote doubled. Names come from synced metadata, never from user
// input.
//
// Its own module (not an export of table-relation-suggest.ts): the semantic
// helper must not import the relation planner, which imports the semantic
// profiler back — a runtime require cycle.

export type QuoteStyle = 'mysql' | 'ansi';

export function quoteIdent(name: string, style: QuoteStyle): string {
  return style === 'mysql'
    ? `\`${name.replace(/`/g, '``')}\``
    : `"${name.replace(/"/g, '""')}"`;
}
