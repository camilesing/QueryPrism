// Spec for the pure Apache Ossie converter (semantic-layer plan M5): the
// expression grammar, the code derivation, document detection and the row
// shaping with its per-item failures.
import {
  convertOssieDocument,
  isOssieDocument,
  ossieCode,
  parseAtomicExpression,
  parseOssieYaml,
} from './ossie-import';

const doc = {
  semantic_model: {
    name: 'shop',
    unknown_key: { ignored: true },
    tables: [
      {
        name: 'sales',
        description: '销售订单',
        synonyms: ['订单表'],
        columns: [
          { name: 'region', description: '销售区域', synonyms: ['区域'] },
          { name: 'id' }, // bare column → no field row
          { name: 'amount', aliases: '金额, 金额列' }, // synonyms absent, aliases used
          { description: 'no name' },
        ],
      },
      { name: 'ghost', description: 'no such table' },
      { description: 'unnamed' },
    ],
    measures: [
      { name: 'Total amount', expr: 'sum(sales.amount)' },
      {
        name: '订单数',
        expression: 'COUNT(DISTINCT sales.id)',
        description: '去重订单',
      },
      { name: 'Avg amount', expr: 'AVG(amount)', dataset: 'sales' },
      { name: 'Composite', expr: 'sum(sales.amount) / count(*)' },
      { name: 'No table', expr: 'max(amount)' },
      { expr: 'min(sales.amount)' },
    ],
    ontology: { terms: [] },
  },
};

describe('parseAtomicExpression', () => {
  it('accepts AGG(table.col) in any case, with or without quotes', () => {
    expect(parseAtomicExpression('sum(sales.amount)')).toEqual({
      aggregation: 'SUM',
      table: 'sales',
      column: 'amount',
    });
    expect(parseAtomicExpression(' SUM( "sales" . "amount" ) ')).toEqual({
      aggregation: 'SUM',
      table: 'sales',
      column: 'amount',
    });
    expect(parseAtomicExpression('min(`sales`.`amount`)')).toEqual({
      aggregation: 'MIN',
      table: 'sales',
      column: 'amount',
    });
    expect(parseAtomicExpression('avg(amount)')).toEqual({
      aggregation: 'AVG',
      table: null,
      column: 'amount',
    });
  });

  it('maps the distinct forms to COUNT_DISTINCT and refuses everything else', () => {
    expect(parseAtomicExpression('count(distinct sales.id)')).toEqual({
      aggregation: 'COUNT_DISTINCT',
      table: 'sales',
      column: 'id',
    });
    expect(parseAtomicExpression('count_distinct(sales.id)')?.aggregation).toBe(
      'COUNT_DISTINCT',
    );
    expect(parseAtomicExpression('count(sales.id)')?.aggregation).toBe('COUNT');
    for (const bad of [
      'sum(sales.amount) / count(*)',
      'sum(a.x) + sum(b.y)',
      'sum(*)',
      'sum(DISTINCT a.x) + 1',
      // DISTINCT outside COUNT would silently become a plain SUM / AVG
      'sum(DISTINCT a.x)',
      'AVG(DISTINCT sales.amount)',
      'max(DISTINCT a.x)',
      '',
      'sum(sales.amount) filter (where x > 1)',
    ]) {
      expect(parseAtomicExpression(bad)).toBeNull();
    }
  });
});

describe('ossieCode', () => {
  it('slugs ASCII names and digests non-Latin ones, stably and distinctly', () => {
    expect(ossieCode('Total Amount')).toBe('total_amount');
    expect(ossieCode('订单总额')).toMatch(/^msr_[0-9a-z]+$/);
    expect(ossieCode('订单总额')).toBe(ossieCode('订单总额'));
    expect(ossieCode('订单总额')).not.toBe(ossieCode('订单数'));
  });
});

describe('isOssieDocument / parseOssieYaml', () => {
  it('detects an object with a semantic_model object', () => {
    expect(isOssieDocument(doc)).toBe(true);
    expect(isOssieDocument({ semantic_model: 'x' })).toBe(false);
    expect(isOssieDocument([doc])).toBe(false);
    expect(isOssieDocument(null)).toBe(false);
  });

  it('parses YAML and JSON text alike; throws on broken YAML', () => {
    const text = 'semantic_model:\n  tables:\n    - name: sales\n';
    expect(isOssieDocument(parseOssieYaml(text))).toBe(true);
    expect(isOssieDocument(parseOssieYaml(JSON.stringify(doc)))).toBe(true);
    expect(() => parseOssieYaml('a: [unclosed')).toThrow();
  });
});

describe('convertOssieDocument', () => {
  const conv = convertOssieDocument(doc, {
    datasourceId: 7,
    nonAtomicReason: 'NOT_ATOMIC',
  });

  it('shapes tables and described columns into semantic rows (meaning falls back to the name)', () => {
    expect(conv.semantics).toEqual([
      {
        entity_type: 'table',
        datasource_id: 7,
        table_name: 'sales',
        meaning: '销售订单',
        aliases: ['订单表'],
        scope: undefined,
      },
      {
        entity_type: 'field',
        datasource_id: 7,
        table_name: 'sales',
        field_name: 'region',
        role: 'other',
        meaning: '销售区域',
        aliases: ['区域'],
        scope: undefined,
      },
      {
        entity_type: 'field',
        datasource_id: 7,
        table_name: 'sales',
        field_name: 'amount',
        role: 'other',
        meaning: 'amount',
        aliases: ['金额', '金额列'],
        scope: undefined,
      },
      {
        entity_type: 'table',
        datasource_id: 7,
        table_name: 'ghost',
        meaning: 'no such table',
        aliases: undefined,
        scope: undefined,
      },
    ]);
    expect(conv.failures).toContainEqual({
      row: 'table:<unnamed>',
      reason: 'ossie_table_unnamed',
    });
  });

  it('shapes atomic measures into metric rows and fails the rest per measure', () => {
    expect(conv.metrics).toEqual([
      {
        kind: 'atomic',
        code: 'total_amount',
        name: 'Total amount',
        description: undefined,
        datasource_id: 7,
        table_name: 'sales',
        field_name: 'amount',
        aggregation: 'SUM',
        scope: undefined,
      },
      {
        kind: 'atomic',
        code: ossieCode('订单数'),
        name: '订单数',
        description: '去重订单',
        datasource_id: 7,
        table_name: 'sales',
        field_name: 'id',
        aggregation: 'COUNT_DISTINCT',
        scope: undefined,
      },
      {
        kind: 'atomic',
        code: 'avg_amount',
        name: 'Avg amount',
        description: undefined,
        datasource_id: 7,
        table_name: 'sales',
        field_name: 'amount',
        aggregation: 'AVG',
        scope: undefined,
      },
    ]);
    expect(conv.failures).toEqual([
      { row: 'table:<unnamed>', reason: 'ossie_table_unnamed' },
      { row: 'measure:Composite', reason: 'NOT_ATOMIC' },
      { row: 'measure:No table', reason: 'NOT_ATOMIC' },
      { row: 'measure:<unnamed>', reason: 'ossie_measure_unnamed' },
    ]);
  });

  it('a non-document yields nothing; a scope is carried onto every row', () => {
    expect(
      convertOssieDocument({}, { datasourceId: 1, nonAtomicReason: 'x' }),
    ).toEqual({ semantics: [], metrics: [], failures: [] });
    const scoped = convertOssieDocument(
      parseOssieYaml('semantic_model:\n  tables:\n    - name: t\n'),
      { datasourceId: 1, scope: 'GLOBAL', nonAtomicReason: 'x' },
    );
    expect(scoped.semantics).toEqual([
      {
        entity_type: 'table',
        datasource_id: 1,
        table_name: 't',
        meaning: 't',
        aliases: undefined,
        scope: 'GLOBAL',
      },
    ]);
  });
});
