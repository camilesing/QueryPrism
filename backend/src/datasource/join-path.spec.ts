import {
  joinBridgeTables,
  junctionNeighbors,
  junctionTables,
} from './join-path';
import type { TableRelationEdge } from './m-schema.builder';

const e = (
  fromTable: string,
  fromField: string,
  toTable: string,
  toField: string,
): TableRelationEdge => ({ fromTable, fromField, toTable, toField });

// orders —(user_id)→ users, orders —(product_id)→ products,
// products —(category_id)→ categories, payments —(order_id)→ orders
const edges = [
  e('orders', 'user_id', 'users', 'id'),
  e('orders', 'product_id', 'products', 'id'),
  e('products', 'category_id', 'categories', 'id'),
  e('payments', 'order_id', 'orders', 'id'),
];

describe('joinBridgeTables (MetaDataImprove M3)', () => {
  it('finds the table connecting two seeds within 2 hops (either edge direction)', () => {
    // users and products share only the connector orders
    expect(joinBridgeTables(edges, ['users', 'products'])).toEqual(['orders']);
    // reversed storage direction still connects (FK graph is undirected)
    expect(joinBridgeTables(edges, ['users', 'payments'])).toEqual(['orders']);
  });

  it('returns [] when the seeds are directly joined (no mid needed)', () => {
    expect(joinBridgeTables(edges, ['orders', 'users'])).toEqual([]);
  });

  it('maxHops 1 yields no intermediate bridges (bridging off)', () => {
    expect(
      joinBridgeTables(edges, ['users', 'products'], undefined, 1),
    ).toEqual([]);
  });

  it('walks farther than 2 hops when maxHops is raised', () => {
    // users — orders — products — categories is a 3-hop chain.
    expect(
      joinBridgeTables(edges, ['users', 'categories'], undefined, 2),
    ).toEqual([]);
    expect(
      joinBridgeTables(edges, ['users', 'categories'], undefined, 3),
    ).toEqual(['orders', 'products']);
  });

  it('keeps every traversed node inside the universe (checked tables)', () => {
    // products hidden → users and categories have no allowed path at 3 hops.
    expect(
      joinBridgeTables(
        edges,
        ['users', 'categories'],
        ['users', 'categories', 'orders'],
        3,
      ),
    ).toEqual([]);
    expect(
      joinBridgeTables(
        edges,
        ['users', 'categories'],
        ['users', 'categories', 'orders', 'products'],
        3,
      ),
    ).toEqual(['orders', 'products']);
  });

  it('does not treat a one-seed neighbor as a bridge', () => {
    // categories only hangs off products — not a connector between seeds
    expect(
      joinBridgeTables(edges, ['users', 'products', 'categories']),
    ).toEqual(['orders']);
  });

  it('needs at least two seeds', () => {
    expect(joinBridgeTables(edges, ['users'])).toEqual([]);
    expect(joinBridgeTables(edges, [])).toEqual([]);
  });

  it('filters bridges through the universe (checked tables)', () => {
    // orders hidden from the LLM → no eligible connector
    expect(
      joinBridgeTables(edges, ['users', 'products'], ['users', 'products']),
    ).toEqual([]);
  });

  it('ignores self-edges and malformed empty names', () => {
    const messy = [...edges, e('x', 'a', 'x', 'b'), e('', 'a', 'y', 'b')];
    expect(joinBridgeTables(messy, ['users', 'products'])).toEqual(['orders']);
  });
});

// ─── junction (bridge) tables (semantic-layer plan M2) ─────────────────────
// Rule: every CHECKED field sits on an edge (either side) and at least two
// distinct fields do. Test shapes translated from auto-ontology's
// fetch_bridge_table_candidates docstring.

describe('junctionTables (semantic-layer plan M2)', () => {
  const graph = [
    // enrollments(student_id, course_id, term_id) — three FKs, nothing else
    e('enrollments', 'student_id', 'students', 'id'),
    e('enrollments', 'course_id', 'courses', 'id'),
    e('enrollments', 'term_id', 'terms', 'id'),
    // order_lines carries a plain quantity column
    e('order_lines', 'order_id', 'orders', 'id'),
    e('order_lines', 'product_id', 'products', 'id'),
    // also_buy links products to itself through two columns
    e('also_buy', 'product_id', 'products', 'id'),
    e('also_buy', 'also_buy_product_id', 'products', 'id'),
    // tree(id, parent_id, root_id) — two self-references
    e('tree', 'parent_id', 'tree', 'id'),
    e('tree', 'root_id', 'tree', 'id'),
    // payments(order_id) — one FK next to ordinary columns
    e('payments', 'order_id', 'orders', 'id'),
  ];
  const checked = new Map<string, Set<string>>([
    ['enrollments', new Set(['student_id', 'course_id', 'term_id'])],
    ['order_lines', new Set(['order_id', 'product_id', 'quantity'])],
    ['also_buy', new Set(['product_id', 'also_buy_product_id'])],
    ['tree', new Set(['id', 'parent_id', 'root_id'])],
    ['payments', new Set(['id', 'order_id', 'amount'])],
    ['students', new Set(['id', 'name'])],
  ]);

  it('a table whose every checked field is a foreign key is a junction', () => {
    expect(junctionTables(graph, checked)).toEqual(
      new Set(['enrollments', 'also_buy', 'tree']),
    );
  });

  it('links to the SAME table twice and self-references both qualify', () => {
    // also_buy targets one table twice; tree points back at itself — the
    // neighbours list tells them apart for the M-Schema label
    expect(junctionNeighbors(graph, 'also_buy')).toEqual(['products']);
    expect(junctionNeighbors(graph, 'tree')).toEqual([]);
    expect(junctionNeighbors(graph, 'enrollments')).toEqual([
      'courses',
      'students',
      'terms',
    ]);
  });

  it('one ordinary column disqualifies the table', () => {
    const out = junctionTables(graph, checked);
    expect(out.has('order_lines')).toBe(false); // quantity
    expect(out.has('payments')).toBe(false); // amount
    expect(out.has('students')).toBe(false); // a key table, not a connector
  });

  it('a key merely REFERENCED by other tables does not make a junction', () => {
    // orders(id, customer_id): customer_id is an FK, but id is only the
    // target of OTHER tables' edges — an entity table, not a connector
    const twoCol = new Map(checked);
    twoCol.set('orders', new Set(['id', 'customer_id']));
    twoCol.set('t1', new Set(['order_id', 'x'])); // references orders.id
    const withIncoming = [
      ...graph,
      e('orders', 'customer_id', 'customers', 'id'),
      e('t1', 'order_id', 'orders', 'id'),
      e('t2', 'order_id', 'orders', 'id'),
    ];
    twoCol.set('t2', new Set(['order_id', 'y']));
    expect(junctionTables(withIncoming, twoCol).has('orders')).toBe(false);
    // a single FK next to a self-reference is still below two FK fields
    expect(
      junctionTables(
        withIncoming,
        new Map([['p', new Set(['id', 'parent_id'])]]),
      ),
    ).toEqual(new Set());
  });

  it('unchecked fields take no part in the judgement', () => {
    // quantity hidden → the remaining fields are all FKs
    const hide = new Map(checked);
    hide.set('order_lines', new Set(['order_id', 'product_id']));
    expect(junctionTables(graph, hide).has('order_lines')).toBe(true);
    // a table with every field hidden has nothing to connect with
    hide.set('order_lines', new Set());
    expect(junctionTables(graph, hide).has('order_lines')).toBe(false);
  });

  it('overrides win both ways', () => {
    const o = new Map([
      ['order_lines', true], // forced in despite quantity
      ['enrollments', false], // forced out despite the structure
    ]);
    expect(junctionTables(graph, checked, o)).toEqual(
      new Set(['order_lines', 'also_buy', 'tree']),
    );
  });

  it('unchecked tables (absent from the map) are never junctions', () => {
    expect(
      junctionTables(graph, new Map([['students', new Set(['id'])]])),
    ).toEqual(new Set());
    expect(junctionTables([], checked)).toEqual(new Set());
  });
});
