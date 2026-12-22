// schema-recall spec (semantic-layer plan M2): the junction set a datasource
// row yields, the clarify-pool filter, and recallNarrowedSchema's forwarding
// of the set to recallTables. The structural rule itself is pinned by
// datasource/join-path.spec.ts.
import {
  resolveEmbeddingConfig,
  type EmbeddingConfig,
} from '../common/config/embedding-config';
import {
  junctionRecallSet,
  recallNarrowedSchema,
  withoutUnmentionedJunctions,
} from './schema-recall';

jest.mock('../common/config/embedding-config', () => ({
  resolveEmbeddingConfig: jest.fn(),
}));

const CFG = { tableTopK: 3 } as unknown as EmbeddingConfig;
const PRISMA = { marker: 'prisma' } as never;

/** orders(id, customer_id), customers(id, name), order_items(order_id,
 *  product_id), products(id) + an unchecked table. Ports = field row ids. */
function datasource(tableRelation: unknown) {
  return {
    tableRelation,
    tables: [
      {
        id: 1,
        tableName: 'Orders',
        checked: true,
        fields: [
          { id: 11, fieldName: 'id', checked: true },
          { id: 12, fieldName: 'customer_id', checked: true },
        ],
      },
      {
        id: 2,
        tableName: 'Customers',
        checked: true,
        fields: [
          { id: 21, fieldName: 'id', checked: true },
          { id: 22, fieldName: 'name', checked: true },
        ],
      },
      {
        id: 3,
        tableName: 'Order_Items',
        checked: true,
        fields: [
          { id: 41, fieldName: 'order_id', checked: true },
          { id: 42, fieldName: 'product_id', checked: true },
        ],
      },
      {
        id: 4,
        tableName: 'Products',
        checked: true,
        fields: [{ id: 31, fieldName: 'id', checked: true }],
      },
      {
        id: 5,
        tableName: 'Hidden_Link',
        checked: false,
        fields: [
          { id: 51, fieldName: 'a', checked: true },
          { id: 52, fieldName: 'b', checked: true },
        ],
      },
    ],
  };
}

/** The graph TableRelationship.vue saves: nodes keyed by Table row id with
 *  ports = Field row ids, edges referencing cell/port ids. */
const cells = (orderItemsJunction?: boolean) => {
  const node = (
    id: number,
    label: string,
    ports: number[],
    junction?: boolean,
  ) => ({
    id,
    shape: 'er-rect',
    attrs: { label: { text: label } },
    ports: { items: ports.map((p) => ({ id: p, group: 'list' })) },
    ...(junction === undefined ? {} : { data: { junction } }),
  });
  return [
    node(1, 'Orders', [11, 12]),
    node(2, 'Customers', [21, 22]),
    node(3, 'Order_Items', [41, 42], orderItemsJunction),
    node(4, 'Products', [31]),
    node(5, 'Hidden_Link', [51, 52]),
    {
      id: 'e1',
      shape: 'edge',
      source: { cell: 1, port: 12 },
      target: { cell: 2, port: 21 },
    },
    {
      id: 'e2',
      shape: 'edge',
      source: { cell: 3, port: 41 },
      target: { cell: 1, port: 11 },
    },
    {
      id: 'e3',
      shape: 'edge',
      source: { cell: 3, port: 42 },
      target: { cell: 4, port: 31 },
    },
    // edges on the unchecked table never count
    {
      id: 'e4',
      shape: 'edge',
      source: { cell: 5, port: 51 },
      target: { cell: 1, port: 11 },
    },
    {
      id: 'e5',
      shape: 'edge',
      source: { cell: 5, port: 52 },
      target: { cell: 4, port: 31 },
    },
  ];
};

describe('junctionRecallSet', () => {
  it('derives lowercased junction names from the X6 graph', () => {
    expect([...junctionRecallSet(datasource(cells()))]).toEqual([
      'order_items',
    ]);
  });

  it('honours a data.junction override on the node', () => {
    expect(junctionRecallSet(datasource(cells(false))).size).toBe(0);
  });

  it('never lists an unchecked table, whatever its edges', () => {
    expect(junctionRecallSet(datasource(cells())).has('hidden_link')).toBe(
      false,
    );
  });

  it('a plain edge array works too; empty / null graphs yield an empty set', () => {
    const plain = [
      {
        fromTable: 'Order_Items',
        fromField: 'order_id',
        toTable: 'Orders',
        toField: 'id',
      },
      {
        fromTable: 'Order_Items',
        fromField: 'product_id',
        toTable: 'Products',
        toField: 'id',
      },
    ];
    expect([...junctionRecallSet(datasource(plain))]).toEqual(['order_items']);
    expect(junctionRecallSet(datasource(null)).size).toBe(0);
    expect(junctionRecallSet(datasource(undefined)).size).toBe(0);
  });
});

describe('withoutUnmentionedJunctions', () => {
  const pool = [
    { id: 1, tableName: 'Orders', comment: '订单' },
    { id: 3, tableName: 'order_items', comment: '订单明细' },
    { id: 2, tableName: 'Customers', comment: '' },
  ];

  it('drops unmentioned junctions, keeps everything else', () => {
    expect(
      withoutUnmentionedJunctions(
        pool,
        '统计客户数',
        new Set(['order_items']),
      ).map((t) => t.id),
    ).toEqual([1, 2]);
  });

  it('keeps a junction the question names or whose comment it carries', () => {
    expect(
      withoutUnmentionedJunctions(
        pool,
        'order_items 有多少行',
        new Set(['order_items']),
      ).map((t) => t.id),
    ).toEqual([1, 3, 2]);
    expect(
      withoutUnmentionedJunctions(
        pool,
        '查询订单明细',
        new Set(['order_items']),
      ).map((t) => t.id),
    ).toEqual([1, 3, 2]);
  });

  it('is a no-op without junctions or with an empty pool', () => {
    expect(withoutUnmentionedJunctions(pool, 'q', new Set())).toBe(pool);
    expect(
      withoutUnmentionedJunctions([], 'q', new Set(['order_items'])),
    ).toEqual([]);
  });
});

describe('recallNarrowedSchema', () => {
  it('forwards the junction set as excludeUnlessMentioned and maps ids', async () => {
    const recallTables = jest.fn().mockResolvedValue([{ id: 7 }, { id: 9 }]);
    const junctions = new Set(['order_items']);
    const out = await recallNarrowedSchema(PRISMA, { recallTables }, 3, 'q', {
      keywords: 'k',
      config: CFG,
      junctions,
    });
    expect(recallTables).toHaveBeenCalledWith(3, 'q', {
      keywords: 'k',
      config: CFG,
      excludeUnlessMentioned: junctions,
    });
    expect(out).toEqual([7, 9]);
    expect(resolveEmbeddingConfig).not.toHaveBeenCalled();
  });

  it('undefined when recall is empty; config resolved when not supplied', async () => {
    (resolveEmbeddingConfig as jest.Mock).mockResolvedValue(CFG);
    const recallTables = jest.fn().mockResolvedValue([]);
    expect(
      await recallNarrowedSchema(PRISMA, { recallTables }, 3, 'q'),
    ).toBeUndefined();
    expect(resolveEmbeddingConfig).toHaveBeenCalledWith(PRISMA);
    expect(recallTables).toHaveBeenCalledWith(3, 'q', {
      keywords: null,
      config: CFG,
      excludeUnlessMentioned: undefined,
    });
  });
});
