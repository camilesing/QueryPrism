// Chat junction (bridge) tables e2e — semantic-layer dev plan M2: the main
// pipeline derives the junction set from the datasource's relation graph,
// hands it to recall as `excludeUnlessMentioned`, and the M-Schema that
// reaches generate_sql labels a BFS-stuffed junction `# 桥表（连接 A、B）`. The
// LLM / datasource / safety providers are faked (SSE-block pattern from
// chat-semantic.e2e-spec); the recall → bridge expansion → junction labelling
// wiring is the REAL pipeline code. The rank-fill exclusion itself is pinned by
// table-recall.spec.ts (recall needs embeddings, which this harness fakes away).
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { DatasourceService } from './../src/datasource/datasource.service';
import { AiQuestionService } from './../src/llm/ai-question.service';
import { GeneratorService } from './../src/llm/generator.service';
import type { LlmGenEvent } from './../src/llm/generator.service';
import { SqlSafetyService } from './../src/chat/sql-safety.service';
import {
  buildMSchema,
  relationIdNamesOf,
} from './../src/datasource/m-schema.builder';
import { junctionRecallSet } from './../src/chat/schema-recall';
import { TOKEN_HEADER, login, type ApiEnvelope } from './helpers/e2e-app';
import { SEED } from './helpers/seed';

function asyncFrom<T>(items: readonly T[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<T> => {
      let i = 0;
      return {
        next: () =>
          i >= items.length
            ? Promise.resolve({ done: true as const, value: undefined })
            : Promise.resolve({ done: false as const, value: items[i++] }),
      };
    },
  };
}

// orders(id, customer_id, amount), customers(id, name), products(id, name),
// order_items(order_id, product_id) — the junction — and payments(id,
// order_id, amount) — an entity table with one FK. Row ids double as X6
// node / port ids, as the relation editor saves them.
const field = (
  id: number,
  fieldName: string,
  isPrimaryKey: boolean,
  fieldIndex: number,
) => ({
  id,
  fieldName,
  fieldType: 'INTEGER',
  fieldComment: null,
  customComment: null,
  isPrimaryKey,
  fieldIndex,
  checked: true,
});
const TABLES = [
  {
    id: 1,
    tableName: 'orders',
    tableComment: '订单',
    customComment: null,
    checked: true,
    fields: [
      field(11, 'id', true, 1),
      field(12, 'customer_id', false, 2),
      field(13, 'amount', false, 3),
    ],
  },
  {
    id: 2,
    tableName: 'customers',
    tableComment: '客户',
    customComment: null,
    checked: true,
    fields: [field(21, 'id', true, 1), field(22, 'name', false, 2)],
  },
  {
    id: 3,
    tableName: 'products',
    tableComment: '商品',
    customComment: null,
    checked: true,
    fields: [field(31, 'id', true, 1), field(32, 'name', false, 2)],
  },
  {
    id: 4,
    tableName: 'order_items',
    tableComment: '订单明细',
    customComment: null,
    checked: true,
    fields: [
      field(41, 'order_id', false, 1),
      field(42, 'product_id', false, 2),
    ],
  },
  {
    id: 5,
    tableName: 'payments',
    tableComment: '支付',
    customComment: null,
    checked: true,
    fields: [
      field(51, 'id', true, 1),
      field(52, 'order_id', false, 2),
      field(53, 'amount', false, 3),
    ],
  },
];
const EDGES = [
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
/** The same graph as X6 cells, optionally with a data.junction override. */
function x6Cells(junctionOverride?: boolean) {
  const node = (t: (typeof TABLES)[number]) => ({
    id: t.id,
    shape: 'er-rect',
    attrs: { label: { text: t.tableName } },
    ports: { items: t.fields.map((f) => ({ id: f.id, group: 'list' })) },
    ...(t.tableName === 'order_items' && junctionOverride !== undefined
      ? { data: { junction: junctionOverride } }
      : {}),
  });
  const edge = (id: string, e: (typeof EDGES)[number]) => {
    const from = TABLES.find((t) => t.tableName === e.fromTable)!;
    const to = TABLES.find((t) => t.tableName === e.toTable)!;
    return {
      id,
      shape: 'edge',
      source: {
        cell: from.id,
        port: from.fields.find((f) => f.fieldName === e.fromField)!.id,
      },
      target: {
        cell: to.id,
        port: to.fields.find((f) => f.fieldName === e.toField)!.id,
      },
    };
  };
  return [...TABLES.map(node), ...EDGES.map((e, i) => edge(`e${i}`, e))];
}

describe('Chat junction (bridge) tables (e2e)', () => {
  let app: INestApplication<App>;
  let token: string;
  let tableRelation: unknown;
  /** Every buildSqlContext call (tableIds + the M-Schema rendered for them)
   *  in call order — the SQL-generation stage first; the result/chart stage
   *  recalls again WITHOUT a junction set (known limitation, schema-recall.ts). */
  let sqlStages: Array<{ tableIds: number[] | undefined; schema: string }>;
  /** Every recall's exclusion set in call order: the SQL-generation stage
   *  comes first; the result/chart stage recalls again WITHOUT a set (known
   *  limitation of M2 — see schema-recall.ts). */
  let recallExcludes: Array<ReadonlySet<string> | undefined>;

  beforeEach(async () => {
    tableRelation = EDGES;
    sqlStages = [];
    recallExcludes = [];
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(GeneratorService)
      .useValue({
        extractKeywords: () =>
          asyncFrom<LlmGenEvent>([{ type: 'content', delta: 'EMPTY' }]),
        generateSql: () =>
          asyncFrom<LlmGenEvent>([
            {
              type: 'result',
              data: {
                success: true,
                sql: 'SELECT 1',
                tables: [],
                chartType: 'table',
                brief: 'junction e2e',
              },
            },
          ]),
        generateChart: () =>
          asyncFrom<LlmGenEvent>([
            {
              type: 'result',
              data: { chartType: 'table', config: { type: 'table' } },
            },
          ]),
        generateAnalysis: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { analysis: '分析' } },
          ]),
        generatePredict: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { predict: '趋势', predictData: [] } },
          ]),
        generateGuessQuestion: () =>
          asyncFrom<LlmGenEvent>([
            { type: 'result', data: { questions: ['q1'] } },
          ]),
      })
      .overrideProvider(AiQuestionService)
      .useValue({
        buildForSelectDatasource: () => ({ engine: 'MySQL' }),
        buildForKeywords: () => ({}),
        // The real builder would call getMSchema here; the fake renders the
        // same pure buildMSchema over exactly the tableIds the pipeline
        // settled on (recall seeds + BFS bridges), with the fake graph.
        buildSqlContext: (ctx: { tableIds?: number[] }) => {
          sqlStages.push({
            tableIds: ctx.tableIds,
            schema: buildMSchema({
              datasourceName: 'fake-ds',
              tables: TABLES.filter(
                (t) => !ctx.tableIds || ctx.tableIds.includes(t.id),
              ),
              tableRelation,
              relationIdNames: relationIdNamesOf(TABLES),
            }),
          });
          return { engine: 'SQLite' };
        },
        buildForResult: () => ({ engine: 'SQLite' }),
      })
      .overrideProvider(DatasourceService)
      .useValue({
        findAll: () =>
          Promise.resolve([
            { id: 1, name: 'fake-ds', description: null, type: 'sqlite' },
          ]),
        findOne: () =>
          Promise.resolve({
            id: 1,
            name: 'fake-ds',
            type: 'sqlite',
            tables: TABLES,
            get tableRelation() {
              return tableRelation;
            },
          }),
        execSql: () => Promise.resolve({ columns: ['id'], rows: [[1]] }),
        recallTables: (
          _id: number,
          _q: string,
          opts?: { excludeUnlessMentioned?: ReadonlySet<string> },
        ) => {
          recallExcludes.push(opts?.excludeUnlessMentioned);
          // recall surfaces the two entity tables; order_items is left to the
          // join-bridge BFS — exactly the division of labour M2 is about
          return Promise.resolve([TABLES[0], TABLES[2]]);
        },
      })
      .overrideProvider(SqlSafetyService)
      .useValue({
        validate: () => ({ ok: true, tables: [] }),
        extractTableNames: () => [],
      })
      .compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    token = await login(app);
  });

  afterEach(async () => {
    await app.close();
  });

  async function ask(question: string): Promise<number> {
    const start = await request(app.getHttpServer())
      .post('/api/v1/chat/start')
      .set(TOKEN_HEADER, token)
      .send({ datasource: SEED.defaultDatasource.id });
    expect(start.status).toBe(200);
    const chatId = (start.body as ApiEnvelope<{ id: number }>).data.id;
    const res = await request(app.getHttpServer())
      .post('/api/v1/chat/question')
      .set(TOKEN_HEADER, token)
      .send({ chat_id: chatId, question });
    expect(res.status).toBe(200);
    await request(app.getHttpServer())
      .delete(`/api/v1/chat/${chatId}`)
      .set(TOKEN_HEADER, token)
      .send({ id: chatId });
    return chatId;
  }

  it('hands the junction set to recall and labels the BFS-stuffed bridge in the schema', async () => {
    // direct check of the derivation on this very fixture
    expect([
      ...junctionRecallSet({ tableRelation: EDGES, tables: TABLES }),
    ]).toEqual(['order_items']);
    await ask('orders 和 products 一共有多少订单明细');
    // the SQL-generation recall got exactly the structural junction, lowercased
    expect(recallExcludes.length).toBeGreaterThan(0);
    expect(recallExcludes[0]).toBeInstanceOf(Set);
    expect([...(recallExcludes[0] ?? [])]).toEqual(['order_items']);
    // the SQL-generation schema: seeds + the one-hop bridge; payments (not a
    // junction, not recalled) stays out
    expect(sqlStages.length).toBeGreaterThan(0);
    const sql = sqlStages[0];
    expect([...(sql.tableIds ?? [])].sort()).toEqual([1, 3, 4]);
    expect(sql.schema).toContain(
      '# Table: order_items # 订单明细 # 桥表（连接 orders、products）',
    );
    expect(sql.schema).not.toMatch(/# Table: orders.*桥表/);
    expect(sql.schema).not.toContain('# Table: payments');
    expect(sql.schema).toContain('order_items(order_id) -> orders(id)');
  });

  it('honours a data.junction=false override on the X6 node', async () => {
    tableRelation = x6Cells(false);
    await ask('orders 和 products 一共有多少订单明细');
    expect(recallExcludes.length).toBeGreaterThan(0);
    expect(recallExcludes[0]).toBeInstanceOf(Set);
    expect([...(recallExcludes[0] ?? [])]).toEqual([]);
    expect(sqlStages[0].schema).not.toContain('桥表');
    // the edges still resolve from the same cells
    expect(sqlStages[0].schema).toContain(
      'order_items(order_id) -> orders(id)',
    );
  });
});
