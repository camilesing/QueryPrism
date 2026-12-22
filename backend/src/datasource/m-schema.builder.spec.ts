import {
  buildMSchema,
  diffRelationEdges,
  junctionOverrides,
  normalizeTableRelation,
  relationIdNamesOf,
  schemaTerms,
  type TableRelationEdge,
} from './m-schema.builder';

describe('normalizeTableRelation', () => {
  it('passes through a plain array of edges', () => {
    const edges = normalizeTableRelation([
      { fromTable: 'a', fromField: 'b', toTable: 'c', toField: 'd' },
    ]);
    expect(edges).toHaveLength(1);
    expect(edges[0].fromTable).toBe('a');
  });

  it('unwraps { edges: [...] }', () => {
    const edges = normalizeTableRelation({
      edges: [{ fromTable: 'a', fromField: 'b', toTable: 'c', toField: 'd' }],
    });
    expect(edges).toHaveLength(1);
  });

  it('returns [] for null / undefined / non-array', () => {
    expect(normalizeTableRelation(null)).toEqual([]);
    expect(normalizeTableRelation(undefined)).toEqual([]);
    expect(normalizeTableRelation('nope')).toEqual([]);
    expect(normalizeTableRelation({ edges: 'nope' })).toEqual([]);
  });

  it('drops malformed edges without throwing', () => {
    const edges = normalizeTableRelation([
      { fromTable: 'a', fromField: 'b', toTable: 'c', toField: 'd' },
      { fromTable: 'a' }, // missing fields — drop
      'garbage',
      null,
    ]);
    expect(edges).toHaveLength(1);
  });
});

// ─── X6 cells normalization (MetaDataImprove M3.1) ─────────────────────────
// The shape TableRelationship.vue actually saves: graph.toJSON().cells with
// er-rect nodes (id = Table row id, label = table name, ports keyed by Field
// row ids) and shape=='edge' cells referencing them by cell/port id.

const x6Cells = [
  {
    id: 11, // Table row id — numeric in the serialized JSON
    shape: 'er-rect',
    label: 'orders',
    attrs: { label: { text: 'orders' } },
    ports: {
      items: [
        {
          id: 111,
          group: 'list',
          attrs: { portNameLabel: { text: 'user_id' } },
        },
        {
          id: 112,
          group: 'list',
          attrs: { portNameLabel: { text: 'amount' } },
        },
      ],
    },
  },
  {
    id: 12,
    shape: 'er-rect',
    label: 'users',
    attrs: { label: { text: 'users' } },
    ports: {
      items: [
        { id: 121, group: 'list', attrs: { portNameLabel: { text: 'id' } } },
      ],
    },
  },
  {
    id: 'edge-1',
    shape: 'edge',
    source: { cell: 11, port: 111 },
    target: { cell: 12, port: 121 },
  },
];

describe('normalizeTableRelation — raw X6 cells (M3.1)', () => {
  it('resolves edge cells through node labels and port labels', () => {
    const edges = normalizeTableRelation(x6Cells);
    expect(edges).toEqual([
      {
        fromTable: 'orders',
        fromField: 'user_id',
        toTable: 'users',
        toField: 'id',
      },
    ]);
  });

  it('prefers synced Table/Field row names over stale canvas labels', () => {
    const names = relationIdNamesOf([
      {
        id: 11,
        tableName: 't_order', // renamed after the graph was saved
        fields: [
          { id: 111, fieldName: 'buyer_id' },
          { id: 112, fieldName: 'amount' },
        ],
      },
      { id: 12, tableName: 't_user', fields: [{ id: 121, fieldName: 'uid' }] },
    ]);
    const edges = normalizeTableRelation(x6Cells, names);
    expect(edges).toEqual([
      {
        fromTable: 't_order',
        fromField: 'buyer_id',
        toTable: 't_user',
        toField: 'uid',
      },
    ]);
  });

  it('drops edges whose endpoint node/port cannot be resolved', () => {
    const cells = [
      ...x6Cells,
      // references a node that was never on the canvas
      {
        id: 'edge-2',
        shape: 'edge',
        source: { cell: 11, port: 111 },
        target: { cell: 99, port: 999 },
      },
      // self-edge (the editor blocks these; defensive)
      {
        id: 'edge-3',
        shape: 'edge',
        source: { cell: 11, port: 111 },
        target: { cell: 11, port: 112 },
      },
    ];
    const edges = normalizeTableRelation(cells);
    expect(edges).toHaveLength(1);
  });

  it('collapses duplicate edges and ignores node cells without ports', () => {
    const cells = [
      ...x6Cells,
      {
        id: 'edge-dup',
        shape: 'edge',
        source: { cell: 11, port: 111 },
        target: { cell: 12, port: 121 },
      },
      { id: 13, shape: 'er-rect', label: 'lonely' },
    ];
    const edges = normalizeTableRelation(cells);
    expect(edges).toHaveLength(1);
  });
});

describe('buildMSchema', () => {
  const baseTable = {
    tableName: 'users',
    tableComment: null,
    customComment: null,
    checked: true,
    fields: [
      {
        fieldName: 'id',
        fieldType: 'INTEGER',
        fieldComment: null,
        customComment: null,
        isPrimaryKey: true,
        fieldIndex: 0,
        checked: true,
      },
      {
        fieldName: 'name',
        fieldType: 'TEXT',
        fieldComment: 'display name',
        customComment: null,
        isPrimaryKey: false,
        fieldIndex: 1,
        checked: true,
      },
      {
        fieldName: 'secret',
        fieldType: 'TEXT',
        fieldComment: null,
        customComment: null,
        isPrimaryKey: false,
        fieldIndex: 2,
        checked: false, // hidden from the LLM
      },
    ],
  };

  it('emits the DB id + schema headers and one line per checked field', () => {
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [baseTable],
    });
    expect(out).toContain('【DB_ID】 shop');
    expect(out).toContain('【Schema】');
    expect(out).toContain('# Table: users');
    expect(out).toContain('id INTEGER (PK)');
    expect(out).toContain('name TEXT # display name');
    expect(out).not.toContain('secret');
  });

  it('prefers customComment over the DB comment', () => {
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [
        {
          ...baseTable,
          tableComment: 'db comment',
          customComment: '用户表',
          fields: [],
        },
      ],
    });
    expect(out).toContain('# Table: users # 用户表');
    expect(out).not.toContain('db comment');
  });

  it('orders fields by fieldIndex, falling back to name when null', () => {
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [
        {
          tableName: 't',
          tableComment: null,
          customComment: null,
          checked: true,
          fields: [
            {
              fieldName: 'zeta',
              fieldType: 'TEXT',
              fieldComment: null,
              customComment: null,
              isPrimaryKey: false,
              fieldIndex: null,
              checked: true,
            },
            {
              fieldName: 'alpha',
              fieldType: 'TEXT',
              fieldComment: null,
              customComment: null,
              isPrimaryKey: false,
              fieldIndex: null,
              checked: true,
            },
          ],
        },
      ],
    });
    const alphaIdx = out.indexOf('alpha');
    const zetaIdx = out.indexOf('zeta');
    expect(alphaIdx).toBeGreaterThan(-1);
    expect(alphaIdx).toBeLessThan(zetaIdx);
  });

  it('omits unchecked tables entirely', () => {
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [{ ...baseTable, checked: false }],
    });
    expect(out).not.toContain('# Table: users');
  });

  it('renders FK lines only between stuffed tables with checked fields (M3.2)', () => {
    const ordersTable = {
      tableName: 'orders',
      tableComment: null,
      customComment: null,
      checked: true,
      fields: [
        {
          fieldName: 'user_id',
          fieldType: 'INTEGER',
          fieldComment: null,
          customComment: null,
          isPrimaryKey: false,
          fieldIndex: 0,
          checked: true,
        },
      ],
    };
    const edges = [
      {
        fromTable: 'orders',
        fromField: 'user_id',
        toTable: 'users',
        toField: 'id',
      },
      // endpoint table not stuffed — dropped (hallucinated-join bait)
      {
        fromTable: 'orders',
        fromField: 'user_id',
        toTable: 'absent',
        toField: 'id',
      },
      // endpoint field hidden via checked:false (users.secret) — dropped
      {
        fromTable: 'users',
        fromField: 'secret',
        toTable: 'orders',
        toField: 'user_id',
      },
    ];
    const withFk = buildMSchema({
      datasourceName: 'shop',
      tables: [baseTable, ordersTable],
      tableRelation: edges,
    });
    expect(withFk).toContain('【Foreign keys】');
    expect(withFk.match(/orders\(user_id\) -> users\(id\)/g)).toHaveLength(1);
    expect(withFk).not.toContain('absent');
    expect(withFk).not.toContain('secret');

    const noFk = buildMSchema({
      datasourceName: 'shop',
      tables: [baseTable],
    });
    expect(noFk).not.toContain('【Foreign keys】');
  });
});

describe('buildMSchema semantics injection (MetaDataImprove M2)', () => {
  const table = {
    tableName: 'sales_order',
    tableComment: 'so header',
    customComment: '自定义备注',
    checked: true,
    fields: [
      {
        fieldName: 'order_status',
        fieldType: 'varchar',
        fieldComment: 'status',
        customComment: null,
        isPrimaryKey: false,
        fieldIndex: 0,
        checked: true,
      },
      {
        fieldName: 'amount',
        fieldType: 'decimal',
        fieldComment: null,
        customComment: '金额',
        isPrimaryKey: false,
        fieldIndex: 1,
        checked: true,
      },
    ],
  };

  it('semantic table meaning beats customComment and DB comment', () => {
    const out = buildMSchema({
      datasourceName: 'ds',
      tables: [table],
      semantics: {
        tableMeanings: { sales_order: '销售订单主表' },
        fieldNotes: {},
      },
    });
    expect(out).toContain('# Table: sales_order # 销售订单主表');
    expect(out).not.toContain('自定义备注');
  });

  it('field note composes role tag + meaning + unit + enum sample', () => {
    const out = buildMSchema({
      datasourceName: 'ds',
      tables: [table],
      semantics: {
        tableMeanings: {},
        fieldNotes: {
          'sales_order.order_status': {
            role: 'dimension',
            meaning: '订单状态',
            enums: [{ value: 'paid', label: '已支付' }, { value: 'refunded' }],
          },
          'sales_order.amount': {
            role: 'metric',
            meaning: '支付金额',
            unit: '元',
          },
        },
      },
    });
    expect(out).toContain(
      'order_status varchar # [维度] 订单状态 (枚举: paid(已支付)/refunded)',
    );
    expect(out).toContain('amount decimal # [指标] 支付金额 (单位: 元)');
  });

  it('falls back to comments for keys without semantics; unchecked fields untouched', () => {
    const out = buildMSchema({
      datasourceName: 'ds',
      tables: [table],
      semantics: { tableMeanings: {}, fieldNotes: {} },
    });
    expect(out).toContain('# Table: sales_order # 自定义备注');
    expect(out).toContain('order_status varchar # status');
  });

  it('does not resolve Object.prototype keys as table meanings', () => {
    const protoTable = {
      ...table,
      tableName: 'constructor',
      customComment: '构造表',
    };
    expect(() =>
      buildMSchema({
        datasourceName: 'ds',
        tables: [protoTable],
        semantics: { tableMeanings: {}, fieldNotes: {} },
      }),
    ).not.toThrow();
    expect(
      buildMSchema({
        datasourceName: 'ds',
        tables: [protoTable],
        semantics: { tableMeanings: {}, fieldNotes: {} },
      }),
    ).toContain('# Table: constructor # 构造表');
  });

  it('clips and flattens long enum values in the note', () => {
    const long = 'x'.repeat(200);
    const out = buildMSchema({
      datasourceName: 'ds',
      tables: [table],
      semantics: {
        tableMeanings: {},
        fieldNotes: {
          'sales_order.order_status': {
            role: 'dimension',
            meaning: '订单状态',
            enums: [{ value: `a\nb${long}`, label: `标\n${long}` }],
          },
        },
      },
    });
    expect(out).toContain('枚举: a b');
    expect(out).not.toContain(long);
    expect(out.split('\n').every((line) => line.length < 500)).toBe(true);
  });
});

describe('schemaTerms (the naming-rule "table metadata" side)', () => {
  const table = {
    tableName: 'Orders',
    tableComment: 'db comment',
    customComment: '订单表',
    checked: true,
    fields: [
      {
        fieldName: 'Amt',
        fieldType: 'INTEGER',
        fieldComment: 'amount',
        customComment: '金额',
        isPrimaryKey: false,
        fieldIndex: 0,
        checked: true,
      },
      {
        fieldName: 'secret',
        fieldType: 'TEXT',
        fieldComment: 'hidden',
        customComment: null,
        isPrimaryKey: false,
        fieldIndex: 1,
        checked: false,
      },
    ],
  };

  it('collects lowercased table/field names and the EFFECTIVE comments', () => {
    expect(schemaTerms([table])).toEqual(
      new Set(['orders', '订单表', 'amt', '金额']),
    );
  });

  it('falls back to the DB comment and skips blank comments', () => {
    expect(schemaTerms([{ ...table, customComment: '  ' }])).toEqual(
      new Set(['orders', 'db comment', 'amt', '金额']),
    );
    expect(
      schemaTerms([
        {
          ...table,
          tableComment: null,
          customComment: null,
          fields: [
            { ...table.fields[0], fieldComment: null, customComment: null },
          ],
        },
      ]),
    ).toEqual(new Set(['orders', 'amt']));
  });

  it('skips unchecked tables and unchecked fields — the LLM never sees them', () => {
    expect(schemaTerms([{ ...table, checked: false }])).toEqual(new Set());
    expect(schemaTerms([table]).has('secret')).toBe(false);
    expect(schemaTerms([])).toEqual(new Set());
  });
});

describe('diffRelationEdges (relation version compare)', () => {
  const edge = (
    fromTable: string,
    fromField: string,
    toTable: string,
    toField: string,
  ): TableRelationEdge => ({ fromTable, fromField, toTable, toField });

  it('reports edges added and removed between two snapshots', () => {
    const from = [edge('orders', 'user_id', 'users', 'id')];
    const to = [
      edge('orders', 'user_id', 'users', 'id'),
      edge('orders', 'product_id', 'products', 'id'),
    ];
    expect(diffRelationEdges(from, to)).toEqual({
      added: [edge('orders', 'product_id', 'products', 'id')],
      removed: [],
    });
    expect(diffRelationEdges(to, from)).toEqual({
      added: [],
      removed: [edge('orders', 'product_id', 'products', 'id')],
    });
  });

  it('ignores edge order and collapses duplicate entries', () => {
    const a = edge('a', 'id', 'b', 'a_id');
    const b = edge('b', 'id', 'c', 'b_id');
    const diff = diffRelationEdges([a, b, a], [b, a]);
    expect(diff).toEqual({ added: [], removed: [] });
  });

  it('handles an empty side', () => {
    const e = edge('a', 'id', 'b', 'a_id');
    expect(diffRelationEdges([], [e])).toEqual({ added: [e], removed: [] });
    expect(diffRelationEdges([e], [])).toEqual({ added: [], removed: [e] });
    expect(diffRelationEdges([], [])).toEqual({ added: [], removed: [] });
  });

  it('treats a renamed field as remove + add, not as the same edge', () => {
    const from = [edge('orders', 'buyer_id', 'users', 'id')];
    const to = [edge('orders', 'user_id', 'users', 'id')];
    const diff = diffRelationEdges(from, to);
    expect(diff.added).toHaveLength(1);
    expect(diff.removed).toHaveLength(1);
  });
});

// ─────────────── residual branch arms (coverage tail) ──────────────────────

describe('semanticFieldNote residual arms (coverage tail)', () => {
  const noteTable = {
    tableName: 't',
    tableComment: null,
    customComment: null,
    checked: true,
    fields: [
      {
        fieldName: 'f',
        fieldType: 'TEXT',
        fieldComment: null,
        customComment: null,
        isPrimaryKey: false,
        fieldIndex: 0,
        checked: true,
      },
    ],
  };
  const build = (note: Record<string, unknown>): string =>
    buildMSchema({
      datasourceName: 'ds',
      tables: [noteTable],
      semantics: {
        tableMeanings: {},
        fieldNotes: note as never,
      },
    });

  it('renders an unmapped role without a bracketed tag', () => {
    const out = build({ 't.f': { role: 'other', meaning: '普通备注' } });
    expect(out).toContain('f TEXT # 普通备注');
    expect(out).not.toContain('[');
  });

  it('keeps the tag and tails when meaning is missing', () => {
    const out = build({
      't.f': { role: 'metric', meaning: undefined, unit: '元' },
    });
    expect(out).toContain('f TEXT # [指标] (单位: 元)');
  });

  it('drops blank/unvalued enums and omits the tail when nothing remains', () => {
    const out = build({
      't.f': {
        role: 'dimension',
        meaning: '状态',
        enums: [
          { value: '', label: '空值' },
          { label: '无值' } as unknown as { value: string },
        ],
      },
    });
    expect(out).toContain('f TEXT # [维度] 状态');
    expect(out).not.toContain('枚举');
  });

  it('renders a bare role+meaning note without any tail', () => {
    const out = build({ 't.f': { role: 'time', meaning: '下单时间' } });
    expect(out).toContain('f TEXT # [时间] 下单时间');
    expect(out).not.toContain('(');
  });
});

describe('edgesFromX6Cells defensive arms (coverage tail)', () => {
  it('drops edges whose source/target metadata is missing or a primitive', () => {
    const cells = [
      ...x6Cells,
      // no source/target at all → cellString(undefined, 'cell') === ''
      { id: 'edge-no-src', shape: 'edge' },
      // source is a primitive, not an object cell ref
      {
        id: 'edge-raw-src',
        shape: 'edge',
        source: 'orders',
        target: { cell: 12, port: 121 },
      },
    ];
    const edges = normalizeTableRelation(cells);
    expect(edges).toHaveLength(1); // only edge-1 survives
    expect(edges[0].toTable).toBe('users');
  });

  it('ignores node cells whose id is missing or a non-finite number', () => {
    const cells = [
      ...x6Cells,
      { shape: 'er-rect', label: 'no-id' }, // id absent → '' → skipped
      { id: NaN, shape: 'er-rect', label: 'nan-id' }, // number, not finite → ''
    ];
    expect(normalizeTableRelation(cells)).toHaveLength(1);
  });

  it('skips malformed port items; a port without a label resolves to empty', () => {
    const cells = [
      {
        id: 11,
        shape: 'er-rect',
        label: 'orders',
        attrs: { label: { text: 'orders' } },
        ports: {
          items: [
            'garbage', // primitive item → skipped
            null, // null item → skipped
            { group: 'list' }, // no port id → skipped
            { id: 113, group: 'list' }, // id present, no label text → ''
          ],
        },
      },
      x6Cells[1], // users node with port 121
      {
        id: 'edge-port-113',
        shape: 'edge',
        source: { cell: 11, port: 113 }, // resolves to field '' → dropped
        target: { cell: 12, port: 121 },
      },
    ];
    // both tables resolve but fromField is '' → the edge is dropped
    expect(normalizeTableRelation(cells)).toEqual([]);
  });
});

describe('buildMSchema residual arms (coverage tail)', () => {
  it('renders fieldType unknown when the column type is null', () => {
    const out = buildMSchema({
      datasourceName: 'ds',
      tables: [
        {
          tableName: 't',
          tableComment: null,
          customComment: null,
          checked: true,
          fields: [
            {
              fieldName: 'f',
              fieldType: null,
              fieldComment: null,
              customComment: null,
              isPrimaryKey: false,
              fieldIndex: 0,
              checked: true,
            },
          ],
        },
      ],
    });
    expect(out).toContain('f unknown');
  });
});

// ─── junction (bridge) tables (semantic-layer plan M2) ─────────────────────

describe('junctionOverrides (semantic-layer plan M2)', () => {
  const names = relationIdNamesOf([
    { id: 11, tableName: 'orders', fields: [] },
    { id: 12, tableName: 'users', fields: [] },
  ]);

  it('reads data.junction off X6 NODE cells, keyed by table name', () => {
    const cells = [
      // row id wins over the canvas label
      {
        id: 11,
        shape: 'er-rect',
        attrs: { label: { text: 'OLD' } },
        data: { junction: true },
      },
      {
        id: 12,
        shape: 'er-rect',
        attrs: { label: { text: 'users' } },
        data: { junction: false },
      },
      // no synced row → the canvas label
      {
        id: 13,
        shape: 'er-rect',
        attrs: { label: { text: 'legacy' } },
        data: { junction: true },
      },
      // null / absent / non-boolean are not overrides
      {
        id: 14,
        shape: 'er-rect',
        attrs: { label: { text: 'x' } },
        data: { junction: null },
      },
      { id: 15, shape: 'er-rect', attrs: { label: { text: 'y' } } },
      {
        id: 16,
        shape: 'er-rect',
        attrs: { label: { text: 'z' } },
        data: { junction: 'yes' },
      },
      // edges carry no override
      {
        id: 'e1',
        shape: 'edge',
        data: { junction: true },
        source: { cell: 11, port: 1 },
        target: { cell: 12, port: 2 },
      },
    ];
    expect(junctionOverrides(cells, names)).toEqual(
      new Map([
        ['orders', true],
        ['users', false],
        ['legacy', true],
      ]),
    );
  });

  it('plain edge arrays, { edges } wrappers and junk yield no overrides', () => {
    const plain = [
      { fromTable: 'a', fromField: 'b', toTable: 'c', toField: 'd' },
    ];
    expect(junctionOverrides(plain)).toEqual(new Map());
    expect(junctionOverrides({ edges: plain })).toEqual(new Map());
    expect(junctionOverrides(null)).toEqual(new Map());
  });
});

describe('buildMSchema — junction (bridge) label (semantic-layer plan M2)', () => {
  const tbl = (tableName: string, fields: Array<[string, boolean]>) => ({
    tableName,
    tableComment: null,
    customComment: null,
    checked: true,
    fields: fields.map(([fieldName, isPrimaryKey], i) => ({
      fieldName,
      fieldType: 'INTEGER',
      fieldComment: null,
      customComment: null,
      isPrimaryKey,
      fieldIndex: i,
      checked: true,
    })),
  });
  const orders = tbl('orders', [
    ['id', true],
    ['customer_id', false],
  ]);
  const customers = tbl('customers', [['id', true]]);
  const products = tbl('products', [['id', true]]);
  const orderItems = {
    ...tbl('order_items', [
      ['order_id', false],
      ['product_id', false],
    ]),
    customComment: '订单明细',
  };
  const payments = tbl('payments', [
    ['id', true],
    ['order_id', false],
    ['amount', false],
  ]);
  const edges = [
    {
      fromTable: 'orders',
      fromField: 'customer_id',
      toTable: 'customers',
      toField: 'id',
    },
    {
      fromTable: 'order_items',
      fromField: 'order_id',
      toTable: 'orders',
      toField: 'id',
    },
    {
      fromTable: 'order_items',
      fromField: 'product_id',
      toTable: 'products',
      toField: 'id',
    },
    {
      fromTable: 'payments',
      fromField: 'order_id',
      toTable: 'orders',
      toField: 'id',
    },
  ];

  it('labels a junction with the tables it connects, after the comment', () => {
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [orders, customers, products, orderItems, payments],
      tableRelation: edges,
    });
    expect(out).toContain(
      '# Table: order_items # 订单明细 # 桥表（连接 orders、products）',
    );
    expect(out).not.toMatch(/# Table: payments.*桥表/); // amount is not a key
    expect(out).not.toMatch(/# Table: orders.*桥表/);
  });

  it('drops the label when the other endpoint is not stuffed (edge invisible)', () => {
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [orders, orderItems],
      tableRelation: edges,
    });
    expect(out).not.toContain('桥表');
  });

  it('a hidden non-key field turns a table into a junction', () => {
    // shipment_links(order_id, warehouse_id, note) with note hidden
    const links = tbl('shipment_links', [
      ['order_id', false],
      ['warehouse_id', false],
      ['note', false],
    ]);
    const hidden = {
      ...links,
      fields: links.fields.map((f) =>
        f.fieldName === 'note' ? { ...f, checked: false } : f,
      ),
    };
    const warehouses = tbl('warehouses', [['id', true]]);
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [orders, warehouses, hidden],
      tableRelation: [
        ...edges,
        {
          fromTable: 'shipment_links',
          fromField: 'order_id',
          toTable: 'orders',
          toField: 'id',
        },
        {
          fromTable: 'shipment_links',
          fromField: 'warehouse_id',
          toTable: 'warehouses',
          toField: 'id',
        },
      ],
    });
    expect(out).toContain(
      '# Table: shipment_links # 桥表（连接 orders、warehouses）',
    );
    expect(out).not.toContain('note INTEGER');
  });

  it('a pure self-reference is labelled 自引用', () => {
    const tree = tbl('tree', [
      ['id', true],
      ['parent_id', false],
      ['root_id', false],
    ]);
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [tree],
      tableRelation: [
        {
          fromTable: 'tree',
          fromField: 'parent_id',
          toTable: 'tree',
          toField: 'id',
        },
        {
          fromTable: 'tree',
          fromField: 'root_id',
          toTable: 'tree',
          toField: 'id',
        },
      ],
    });
    expect(out).toContain('# Table: tree # 桥表（自引用）');
  });

  it('labels a table whose prefix twin was not stuffed (plan M7)', () => {
    const cols = ['ID', 'NAME', 'STATUS'];
    const fam = (prefix: string, base: string) => ({
      ...tbl(
        `${prefix}_${base}`,
        cols.map((c, i) => [c, i === 0]),
      ),
    });
    const allTables = [
      fam('OLD', 'ROOMS'),
      fam('NEW', 'ROOMS'),
      fam('OLD', 'BUILDING'),
      fam('NEW', 'BUILDING'),
      fam('OLD', 'STAFF'),
      fam('NEW', 'STAFF'),
    ];
    // only the NEW_ copies are stuffed → each names its OLD_ twin
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: allTables.filter((t) => t.tableName.startsWith('NEW_')),
      allTables,
    });
    expect(out).toContain('# Table: NEW_ROOMS # 同构副本：OLD_ROOMS（未加载）');
    expect(out).toContain('# Table: NEW_STAFF # 同构副本：OLD_STAFF（未加载）');
    expect(out).not.toContain('# Table: OLD_ROOMS');
    // both copies stuffed → nothing to report; after a comment and a bridge label
    const both = buildMSchema({
      datasourceName: 'shop',
      tables: [allTables[0], allTables[1]],
      allTables: allTables.slice(0, 2),
    });
    expect(both).not.toContain('同构副本');
    // without allTables the families are resolved over the stuffed set alone
    const alone = buildMSchema({
      datasourceName: 'shop',
      tables: allTables.filter((t) => t.tableName.startsWith('NEW_')),
    });
    expect(alone).not.toContain('同构副本');
  });

  it('an X6 node data.junction override wins both ways', () => {
    const rows = [
      {
        id: 1,
        tableName: 'orders',
        fields: [
          { id: 11, fieldName: 'id' },
          { id: 12, fieldName: 'customer_id' },
        ],
      },
      {
        id: 2,
        tableName: 'order_items',
        fields: [
          { id: 41, fieldName: 'order_id' },
          { id: 42, fieldName: 'product_id' },
        ],
      },
      { id: 3, tableName: 'products', fields: [{ id: 31, fieldName: 'id' }] },
      {
        id: 5,
        tableName: 'payments',
        fields: [
          { id: 51, fieldName: 'id' },
          { id: 52, fieldName: 'order_id' },
          { id: 53, fieldName: 'amount' },
        ],
      },
    ];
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
    const edge = (
      id: string,
      c: number,
      p: number,
      tc: number,
      tp: number,
    ) => ({
      id,
      shape: 'edge',
      source: { cell: c, port: p },
      target: { cell: tc, port: tp },
    });
    const cells = [
      node(1, 'orders', [11, 12]),
      node(2, 'order_items', [41, 42], false), // structural junction, forced ordinary
      node(3, 'products', [31]),
      node(5, 'payments', [51, 52, 53], true), // has amount, forced bridge
      edge('e1', 2, 41, 1, 11),
      edge('e2', 2, 42, 3, 31),
      edge('e3', 5, 52, 1, 11),
    ];
    const out = buildMSchema({
      datasourceName: 'shop',
      tables: [orders, orderItems, products, payments],
      tableRelation: cells,
      relationIdNames: relationIdNamesOf(rows),
    });
    expect(out).toContain('# Table: payments # 桥表（连接 orders）');
    expect(out).not.toMatch(/# Table: order_items.*桥表/);
    // the FK lines still come from the same cells
    expect(out).toContain('order_items(order_id) -> orders(id)');
  });
});
