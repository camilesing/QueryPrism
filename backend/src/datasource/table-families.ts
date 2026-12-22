// Table families — copies of one schema told apart by a table-name prefix
// (semantic-layer dev plan M7; NVIDIA auto-ontology semantic/term_families.py,
// re-implemented — not copied — for QueryPrism's table / FK-edge model, where
// one datasource IS the schema).
//
// A warehouse migrated from one system keeps both copies: OLD_ROOMS beside
// NEW_ROOMS, OLD_BUILDING beside NEW_BUILDING. Each prefix is a *family*, and
// two tables with the same name after it are *twins*. Shown to the LLM, two
// copies of one table make it pick either; the M-Schema therefore labels a
// stuffed table whose twin is NOT stuffed (`# 同构副本：OLD_ROOMS（未加载）`)
// so the model knows the other copy exists and is not available. Recall ranking
// is deliberately unchanged — there is no evidence that a copy should rank
// lower.
//
// Algorithm, per pair of prefixes P / Q (thresholds are auto-ontology's):
//   1. mirrored edges — an FK edge P_A.x — P_B.y whose counterpart Q_A.x — Q_B.y
//      exists too, column names compared after stripping each table's prefix;
//   2. twins — same base name, prefix-stripped column sets overlapping by
//      Jaccard >= MIN_TWIN_JACCARD, or >= MIN_EDGE_TWIN_JACCARD when the table
//      is an endpoint of a mirrored edge; *_HIST / *_HISTORY are never twins;
//   3. confirmation — twins + mirrored edges between twins >= MIN_PAIR_EVIDENCE
//      (one coincidental base name is not a family);
//   4. expansion — a confirmed family also takes every table with its prefix
//      that edges connect to a member, transitively but only through tables
//      with that same prefix (a shared DIM_DATE cannot carry it across).
// A prefix in several confirmed pairs (V1_ / V2_ / V3_) gets one family holding
// the twins of all of them.
//
// PURE and DB-free. Known limitations (next to the code that owns them):
// structural only — two copies whose columns drifted apart beyond the Jaccard
// bar are not twins; a family needs the FK graph for edges (missing edges only
// weaken relaxation and expansion, never confirmation by column overlap);
// twins are matched by base name, so a renamed copy is not recognised; the
// label only appears when BOTH copies are checked tables of the datasource.
import type { TableRelationEdge } from './m-schema.builder';

export interface FamilyTable {
  tableName: string;
  fields: ReadonlyArray<{ fieldName: string }>;
}

export interface TableFamily {
  prefix: string;
  /** Member tables that are twins of a table in a sibling family. */
  twins: string[];
  /** twins plus the tables reached by same-prefix edges, sorted. */
  members: string[];
  /** Mirrored edges between twins across the confirmed pair(s). */
  mirroredEdges: number;
}

export const MIN_TWIN_JACCARD = 0.8;
export const MIN_EDGE_TWIN_JACCARD = 0.5;
export const MIN_PAIR_EVIDENCE = 3;
export const HISTORY_TOKENS: ReadonlySet<string> = new Set(['HIST', 'HISTORY']);

/** Upper-cased alphanumeric tokens of a name (`OLD_ROOMS` → OLD, ROOMS). */
export function nameTokens(name: string): string[] {
  return name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
}

/** `name` upper-cased without a leading `<prefix>_`. */
export function stripTablePrefix(name: string, prefix: string): string {
  const upper = name.toUpperCase();
  const lead = `${prefix}_`;
  return upper.startsWith(lead) && upper !== lead
    ? upper.slice(lead.length)
    : upper;
}

export function jaccard(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): number {
  const union = new Set([...a, ...b]).size;
  if (union === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / union;
}

interface Indexed {
  name: string;
  prefix: string;
  base: string;
  columns: Set<string>;
  isHistory: boolean;
}

/** The Set a Map holds for `key`, created on first use. */
function setIn<V>(map: Map<string, Set<V>>, key: string): Set<V> {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set<V>()));
  return set;
}

/** A Map value created on first use (nested maps). */
function setInMap<V>(
  map: Map<string, Map<string, V>>,
  key: string,
): Map<string, V> {
  let inner = map.get(key);
  if (!inner) map.set(key, (inner = new Map<string, V>()));
  return inner;
}

/** An undirected edge between two (base name, stripped column) endpoints. */
function signature(a: Indexed, colA: string, b: Indexed, colB: string): string {
  const pair = (t: Indexed, c: string) =>
    `${t.base}.${stripTablePrefix(c, t.prefix)}`;
  const ends = [pair(a, colA), pair(b, colB)].sort();
  return ends.join('|');
}

function indexTables(tables: ReadonlyArray<FamilyTable>): Map<string, Indexed> {
  const out = new Map<string, Indexed>();
  for (const t of tables) {
    const tokens = nameTokens(t.tableName);
    if (tokens.length < 2) continue; // a one-word name has no prefix
    const prefix = tokens[0];
    out.set(t.tableName, {
      name: t.tableName,
      prefix,
      base: tokens.slice(1).join('_'),
      columns: new Set(
        t.fields.map((f) => stripTablePrefix(f.fieldName, prefix)),
      ),
      isHistory: HISTORY_TOKENS.has(tokens[tokens.length - 1]),
    });
  }
  return out;
}

/** The prefix families of one datasource, ordered by prefix. */
export function resolveTableFamilies(
  tables: ReadonlyArray<FamilyTable>,
  edges: readonly TableRelationEdge[],
): TableFamily[] {
  const indexed = indexTables(tables);
  const byPrefix = new Map<string, Map<string, Indexed>>();
  const signatures = new Map<string, Set<string>>();
  const neighbours = new Map<string, Set<string>>();
  for (const t of indexed.values()) {
    const bases = setInMap(byPrefix, t.prefix);
    // first wins — two tables of one prefix share a base name only when they
    // differ in case or separators (OLD_ROOMS beside old_rooms)
    if (!bases.has(t.base)) bases.set(t.base, t);
  }
  for (const e of edges) {
    const a = indexed.get(e.fromTable);
    const b = indexed.get(e.toTable);
    if (!a || !b || a.name === b.name || a.prefix !== b.prefix) continue;
    setIn(neighbours, a.name).add(b.name);
    setIn(neighbours, b.name).add(a.name);
    setIn(signatures, a.prefix).add(signature(a, e.fromField, b, e.toField));
  }
  const prefixes = [...byPrefix.keys()].sort();
  const members = new Map<string, Set<string>>();
  const mirroredCount = new Map<string, number>();
  for (let i = 0; i < prefixes.length; i++) {
    for (let j = i + 1; j < prefixes.length; j++) {
      const p = byPrefix.get(prefixes[i])!;
      const q = byPrefix.get(prefixes[j])!;
      const sigP = signatures.get(prefixes[i]) ?? new Set<string>();
      const sigQ = signatures.get(prefixes[j]) ?? new Set<string>();
      const shared = [...sigP].filter((s) => sigQ.has(s));
      const edgeBases = new Set(
        shared.flatMap((s) => s.split('|').map((end) => end.split('.')[0])),
      );
      const twins: Array<[Indexed, Indexed]> = [];
      for (const base of [...p.keys()].filter((b) => q.has(b)).sort()) {
        const a = p.get(base)!;
        const b = q.get(base)!;
        if (a.isHistory || b.isHistory) continue;
        const bar = edgeBases.has(base)
          ? MIN_EDGE_TWIN_JACCARD
          : MIN_TWIN_JACCARD;
        if (jaccard(a.columns, b.columns) >= bar) twins.push([a, b]);
      }
      const twinBases = new Set(twins.map(([a]) => a.base));
      const mirrored = shared.filter((s) =>
        s.split('|').every((end) => twinBases.has(end.split('.')[0])),
      ).length;
      if (twins.length + mirrored < MIN_PAIR_EVIDENCE) continue;
      for (const pi of [prefixes[i], prefixes[j]]) {
        const own = pi === prefixes[i];
        const set = setIn(members, pi);
        for (const [a, b] of twins) set.add(own ? a.name : b.name);
        mirroredCount.set(pi, (mirroredCount.get(pi) ?? 0) + mirrored);
      }
    }
  }
  const families: TableFamily[] = [];
  for (const prefix of [...members.keys()].sort()) {
    const twinNames = setIn(members, prefix);
    // BFS over same-prefix neighbours only (that is what keeps it in the family)
    const found = new Set(twinNames);
    const frontier = [...twinNames];
    while (frontier.length) {
      for (const n of neighbours.get(frontier.pop()!) ?? []) {
        if (!found.has(n)) {
          found.add(n);
          frontier.push(n);
        }
      }
    }
    families.push({
      prefix,
      twins: [...twinNames].sort(),
      members: [...found].sort(),
      mirroredEdges: mirroredCount.get(prefix) ?? 0,
    });
  }
  return families;
}

/** The NOT-loaded twins of a loaded table: members of sibling families with
 *  the same base name that the schema did not stuff. Empty for a table without
 *  a prefix or without a family. */
export function unloadedTwins(
  families: readonly TableFamily[],
  loaded: ReadonlySet<string>,
  tableName: string,
): string[] {
  const tokens = nameTokens(tableName);
  if (tokens.length < 2) return [];
  const [prefix, ...rest] = tokens;
  const base = rest.join('_');
  const out = new Set<string>();
  for (const f of families) {
    if (f.prefix === prefix) continue;
    for (const m of f.members) {
      const mt = nameTokens(m);
      if (mt.length >= 2 && mt.slice(1).join('_') === base && !loaded.has(m))
        out.add(m);
    }
  }
  return [...out].sort();
}
