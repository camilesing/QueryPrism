// Spec for the table-family resolver (semantic-layer plan M7). The cases of
// auto-ontology's test_term_families.py are translated one for one (one
// datasource = one schema, so the cross-schema cases do not apply).
import type { TableRelationEdge } from './m-schema.builder';
import {
  jaccard,
  nameTokens,
  resolveTableFamilies,
  stripTablePrefix,
  unloadedTwins,
  type FamilyTable,
} from './table-families';

/** `_copies(prefix, bases)`: PREFIX_<base> with the shared column set. */
function copies(prefix: string, bases: string[]): FamilyTable[] {
  return bases.map((base) => ({
    tableName: `${prefix}_${base}`,
    fields: ['ID', 'NAME', 'STATUS'].map((fieldName) => ({ fieldName })),
  }));
}
function table(tableName: string, columns: string[] = []): FamilyTable {
  return { tableName, fields: columns.map((fieldName) => ({ fieldName })) };
}
function edge(
  fromTable: string,
  fromField: string,
  toTable: string,
  toField: string,
): TableRelationEdge {
  return { fromTable, fromField, toTable, toField };
}
const membersOf = (
  families: ReturnType<typeof resolveTableFamilies>,
  prefix: string,
) => families.find((f) => f.prefix === prefix)?.members ?? [];

describe('nameTokens / stripTablePrefix / jaccard', () => {
  it('splits on non-alphanumerics, upper-cases, and strips only a leading prefix', () => {
    expect(nameTokens('old_rooms v2')).toEqual(['OLD', 'ROOMS', 'V2']);
    expect(nameTokens('rooms')).toEqual(['ROOMS']);
    expect(stripTablePrefix('OLD_ROOMS', 'OLD')).toBe('ROOMS');
    expect(stripTablePrefix('ROOMS_OLD', 'OLD')).toBe('ROOMS_OLD');
    expect(stripTablePrefix('OLD', 'OLD')).toBe('OLD');
  });

  it('Jaccard is 0 on an empty union and symmetric otherwise', () => {
    expect(jaccard(new Set(), new Set())).toBe(0);
    expect(
      jaccard(new Set(['a', 'b', 'c']), new Set(['a', 'b', 'd'])),
    ).toBeCloseTo(2 / 4);
  });
});

describe('resolveTableFamilies', () => {
  it('three twins make a family pair', () => {
    const bases = ['ROOMS', 'BUILDING', 'STAFF'];
    const families = resolveTableFamilies(
      [...copies('OLD', bases), ...copies('NEW', bases)],
      [],
    );
    expect(families.map((f) => f.prefix)).toEqual(['NEW', 'OLD']);
    expect(membersOf(families, 'OLD')).toEqual([
      'OLD_BUILDING',
      'OLD_ROOMS',
      'OLD_STAFF',
    ]);
    expect(families[1].twins).toEqual([
      'OLD_BUILDING',
      'OLD_ROOMS',
      'OLD_STAFF',
    ]);
    expect(families[1].mirroredEdges).toBe(0);
  });

  it('two twins are not enough', () => {
    expect(
      resolveTableFamilies(
        [...copies('OLD', ['A', 'B']), ...copies('NEW', ['A', 'B'])],
        [],
      ),
    ).toEqual([]);
  });

  it('columns below the bar are not twins', () => {
    const rows = [
      table('OLD_A', ['ID', 'NAME', 'STATUS']),
      table('NEW_A', ['ID', 'PRICE', 'QTY']),
      ...copies('OLD', ['B', 'C']),
      ...copies('NEW', ['B', 'C']),
    ];
    // A differs (1/5 < 0.8) → only B and C are twins → not enough
    expect(resolveTableFamilies(rows, [])).toEqual([]);
  });

  it('prefixed column names match after stripping', () => {
    const rows = [
      table('OLD_A', ['OLD_ID', 'OLD_NAME']),
      table('NEW_A', ['NEW_ID', 'NEW_NAME']),
      ...copies('OLD', ['B', 'C']),
      ...copies('NEW', ['B', 'C']),
    ];
    expect(membersOf(resolveTableFamilies(rows, []), 'OLD')).toEqual([
      'OLD_A',
      'OLD_B',
      'OLD_C',
    ]);
  });

  it('history tables are never twins', () => {
    const rows = [
      table('OLD_ROOMS_HIST', ['ID']),
      table('NEW_ROOMS_HIST', ['ID']),
      table('OLD_LOGS_HISTORY', ['ID']),
      table('NEW_LOGS_HISTORY', ['ID']),
      ...copies('OLD', ['B']),
      ...copies('NEW', ['B']),
    ];
    // 1 twin + 2 history pairs that do not count → below the evidence bar
    expect(resolveTableFamilies(rows, [])).toEqual([]);
  });

  it('three versions share one family per prefix', () => {
    const bases = ['ROOMS', 'BUILDING', 'STAFF'];
    const families = resolveTableFamilies(
      [...copies('V1', bases), ...copies('V2', bases), ...copies('V3', bases)],
      [],
    );
    expect(families.map((f) => f.prefix)).toEqual(['V1', 'V2', 'V3']);
    for (const f of families) expect(f.twins).toHaveLength(3);
  });

  it('a word prefix without twins is no family', () => {
    // SALES_ORDER / SALES_ORDER_LINE share the word SALES, but no other prefix
    // carries ORDER / ORDER_LINE twins
    const rows = [
      table('SALES_ORDER', ['ID']),
      table('SALES_ORDER_LINE', ['ID']),
      ...copies('OLD', ['A', 'B', 'C']),
    ];
    expect(
      resolveTableFamilies(rows, [
        edge('SALES_ORDER_LINE', 'ORDER_ID', 'SALES_ORDER', 'ID'),
      ]),
    ).toEqual([]);
  });

  it('a mirrored edge counts as evidence and relaxes the twin bar', () => {
    const rows = [
      table('OLD_ROOMS', ['ROOM_ID', 'BUILDING_ID', 'FLOOR', 'CAPACITY']),
      table('NEW_ROOMS', ['ROOM_ID', 'BUILDING_ID', 'FLOOR', 'SEATS']),
      ...copies('OLD', ['BUILDING']),
      ...copies('NEW', ['BUILDING']),
    ];
    const edges = [
      edge('OLD_ROOMS', 'BUILDING_ID', 'OLD_BUILDING', 'BUILDING_ID'),
      edge('NEW_ROOMS', 'BUILDING_ID', 'NEW_BUILDING', 'BUILDING_ID'),
    ];
    // without the edges ROOMS is 3/5 = 0.6 < 0.8 → only BUILDING → no family
    expect(resolveTableFamilies(rows, [])).toEqual([]);
    const families = resolveTableFamilies(rows, edges);
    expect(membersOf(families, 'NEW')).toEqual(['NEW_BUILDING', 'NEW_ROOMS']);
    expect(families.every((f) => f.mirroredEdges === 1)).toBe(true);
  });

  it('an edge on different columns is not mirrored', () => {
    const rows = [
      table('OLD_ROOMS', ['ROOM_ID', 'BUILDING_ID']),
      table('NEW_ROOMS', ['ROOM_ID', 'BUILDING_ID']),
      ...copies('OLD', ['BUILDING']),
      ...copies('NEW', ['BUILDING']),
    ];
    const edges = [
      edge('OLD_ROOMS', 'ROOM_ID', 'OLD_BUILDING', 'ID'),
      edge('NEW_ROOMS', 'BUILDING_ID', 'NEW_BUILDING', 'BUILDING_ID'),
    ];
    // the signatures differ → not shared → ROOMS below the strict bar → 1 twin
    expect(resolveTableFamilies(rows, edges)).toEqual([]);
  });

  it('mirrored edges ignore direction and prefixed column names', () => {
    const rows = [
      table('OLD_ROOMS', ['ROOM_ID', 'BUILDING_ID']),
      table('NEW_ROOMS', ['ROOM_ID', 'NEW_BUILDING_ID']),
      ...copies('OLD', ['BUILDING']),
      ...copies('NEW', ['BUILDING']),
    ];
    const edges = [
      edge('OLD_ROOMS', 'BUILDING_ID', 'OLD_BUILDING', 'ID'),
      // reversed direction, and the FK column carries its table's prefix
      edge('NEW_BUILDING', 'ID', 'NEW_ROOMS', 'NEW_BUILDING_ID'),
    ];
    const families = resolveTableFamilies(rows, edges);
    expect(membersOf(families, 'OLD')).toEqual(['OLD_BUILDING', 'OLD_ROOMS']);
    expect(families[0].mirroredEdges).toBe(1);
  });

  it('expansion follows edges within the prefix only', () => {
    const bases = ['ROOMS', 'BUILDING', 'STAFF'];
    const rows = [
      ...copies('OLD', bases),
      ...copies('NEW', bases),
      table('OLD_AUDIT', ['ROOM_ID']),
      table('OLD_AUDIT_LOG', ['AUDIT_ID']),
      table('OLD_ROOMS_HIST', ['ROOM_ID']),
      table('OLD_ISOLATED'),
      table('DIM_DATE', ['DATE_ID']),
      table('DIM_CALENDAR', ['DATE_ID']),
    ];
    const edges = [
      edge('OLD_AUDIT', 'ROOM_ID', 'OLD_ROOMS', 'ID'),
      edge('OLD_AUDIT_LOG', 'AUDIT_ID', 'OLD_AUDIT', 'AUDIT_ID'),
      edge('OLD_ROOMS_HIST', 'ROOM_ID', 'OLD_ROOMS', 'ID'),
      // a cross-prefix edge never carries the family into DIM_*
      edge('OLD_STAFF', 'DATE_ID', 'DIM_DATE', 'DATE_ID'),
      edge('DIM_CALENDAR', 'DATE_ID', 'DIM_DATE', 'DATE_ID'),
    ];
    const families = resolveTableFamilies(rows, edges);
    expect(membersOf(families, 'OLD')).toEqual([
      'OLD_AUDIT',
      'OLD_AUDIT_LOG',
      'OLD_BUILDING',
      'OLD_ROOMS',
      'OLD_ROOMS_HIST',
      'OLD_STAFF',
    ]);
    const old = families.find((f) => f.prefix === 'OLD')!;
    expect([old.twins.length, old.members.length - old.twins.length]).toEqual([
      3, 3,
    ]);
    expect(families.map((f) => f.prefix)).toEqual(['NEW', 'OLD']);
  });

  it('an unconfirmed prefix never expands', () => {
    const rows = [
      ...copies('OLD', ['A', 'B']),
      ...copies('NEW', ['A', 'B']),
      table('OLD_EXTRA', ['A_ID']),
    ];
    const edges = [edge('OLD_EXTRA', 'A_ID', 'OLD_A', 'ID')];
    expect(resolveTableFamilies(rows, edges)).toEqual([]);
  });

  it('tables without a prefix take no part', () => {
    expect(
      resolveTableFamilies(
        [table('ORDERS', ['ID']), table('CUSTOMERS', ['ID'])],
        [],
      ),
    ).toEqual([]);
  });
});

describe('unloadedTwins', () => {
  const bases = ['ROOMS', 'BUILDING', 'STAFF'];
  const families = resolveTableFamilies(
    [...copies('OLD', bases), ...copies('NEW', bases)],
    [],
  );

  it('names the sibling-family copy of a loaded table that was not stuffed', () => {
    expect(
      unloadedTwins(families, new Set(['NEW_ROOMS']), 'NEW_ROOMS'),
    ).toEqual(['OLD_ROOMS']);
    // both copies loaded → nothing to report
    expect(
      unloadedTwins(families, new Set(['NEW_ROOMS', 'OLD_ROOMS']), 'NEW_ROOMS'),
    ).toEqual([]);
    // a table outside any family
    expect(unloadedTwins(families, new Set(), 'DIM_DATE')).toEqual([]);
    expect(unloadedTwins(families, new Set(), 'ORDERS')).toEqual([]);
  });
});
