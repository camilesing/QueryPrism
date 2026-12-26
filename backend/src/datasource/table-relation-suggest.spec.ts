// Spec for the pure relation-suggestion functions (semantic-layer dev plan
// M1). The test_fk_values.py ambiguity params are translated one for one.
import {
  buildProbeSql,
  buildRelationSuggestions,
  isDenseKey,
  isValueSearchAmbiguous,
  judgeProbe,
  nameAffinity,
  planRelationProbes,
  relationNameTokens,
  typeFamilyOf,
  type ConfirmedCandidate,
  type RelationCandidate,
  type RelationSamples,
  type SuggestTable,
} from './table-relation-suggest';
import { quoteIdent } from './sql-quote';
import { profileColumns } from '../semantic/semantic-proposal';

/** [name, type, isPrimaryKey] — every field checked unless said otherwise. */
type FieldSpec = [string, string, boolean?];

function table(
  name: string,
  fields: FieldSpec[],
  checked = true,
): SuggestTable {
  return {
    tableName: name,
    checked,
    fields: fields.map(([fieldName, fieldType, isPrimaryKey]) => ({
      fieldName,
      fieldType,
      isPrimaryKey: isPrimaryKey ?? false,
      checked: true,
    })),
  };
}

/** One sample per table, columns aligned with the connector's `SELECT *`. */
function samplesOf(
  entries: Array<[string, string[], unknown[][], boolean?]>,
): RelationSamples {
  return new Map(
    entries.map(([name, columns, rows, complete]) => [
      name,
      { columns, rows, complete: complete ?? true },
    ]),
  );
}

function pair(c: RelationCandidate): string {
  return `${c.fromTable}.${c.fromField}→${c.toTable}.${c.toField}`;
}

function confirmed(
  c: RelationCandidate,
  containment: number,
  source: 'probe' | 'sample' = 'probe',
): ConfirmedCandidate {
  return { ...c, containment, containmentSource: source };
}

describe('relationNameTokens / nameAffinity', () => {
  it('splits on _, digits and camelCase and drops generic key words', () => {
    expect(relationNameTokens('customer_id')).toEqual(['customer']);
    expect(relationNameTokens('CustomerID')).toEqual(['customer']);
    expect(relationNameTokens('pk_fk_id')).toEqual([]);
    expect(relationNameTokens('order_item_detail')).toEqual([
      'order',
      'item',
      'detail',
    ]);
    expect(relationNameTokens('address2line1')).toEqual([
      'address',
      '2',
      'line',
      '1',
    ]);
  });

  it('plural stem + a >= 3-char prefix: customer/customer_id meet customers', () => {
    expect(nameAffinity(['customer'], ['customers'])).toBe(1);
    expect(nameAffinity(['cust'], ['customers'])).toBe(1);
    expect(nameAffinity(['country'], ['countries'])).toBe(1);
    expect(nameAffinity(['ab'], ['abc'])).toBe(0);
    expect(nameAffinity(['qty'], ['customers'])).toBe(0);
    expect(
      nameAffinity(
        relationNameTokens('order_item_id'),
        relationNameTokens('order_items'),
      ),
    ).toBe(2);
    expect(
      nameAffinity(
        relationNameTokens('order_item_id'),
        relationNameTokens('items'),
      ),
    ).toBe(1);
  });
});

describe('isValueSearchAmbiguous (test_fk_values.py::test_value_search_ambiguity)', () => {
  it.each([
    ['customer_ref', [1, 2, 3], true],
    ['flag', ['Y', 'N'], true],
    ['customer_ref', [1, 2, 1000], false],
    ['customer_name', ['Acme Corp', 'Globex'], true],
    ['ProductTitle', ['Alpha', 'Beta'], true],
    ['store_code', ['ST-001', 'ST-002'], false],
    ['anything', [], true],
  ] as const)('%s %j → %s', (name, values, expected) => {
    expect(isValueSearchAmbiguous(name, values)).toBe(expected);
  });
});

describe('typeFamilyOf / isDenseKey', () => {
  it('maps declared types to families', () => {
    expect(typeFamilyOf('int(11)')).toBe('integer');
    expect(typeFamilyOf('bigint')).toBe('integer');
    expect(typeFamilyOf('INTEGER')).toBe('integer');
    expect(typeFamilyOf('serial')).toBe('integer');
    expect(typeFamilyOf('varchar(50)')).toBe('text');
    expect(typeFamilyOf('timestamp')).toBe('date');
    expect(typeFamilyOf('decimal(10,2)')).toBe('number');
    expect(typeFamilyOf('boolean')).toBe('boolean');
    expect(typeFamilyOf(null)).toBe('other');
    expect(typeFamilyOf('point')).toBe('other');
  });

  it('dense: integer run no wider than twice its distinct count', () => {
    const of = (values: number[]) =>
      profileColumns(
        ['v'],
        values.map((v) => [v]),
        {
          fieldTypes: { v: 'INTEGER' },
        },
      )[0];
    expect(isDenseKey(of([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))).toBe(true);
    expect(isDenseKey(of([100, 101, 102, 103, 104]))).toBe(true);
    expect(isDenseKey(of([1, 100, 200, 300, 400]))).toBe(false);
    expect(isDenseKey(of([1, 1, 1, 1, 1, 2, 2, 2]))).toBe(false);
    expect(
      isDenseKey(
        profileColumns(
          ['v'],
          [1.5, 2.5, 3.5, 4.5, 5.5].map((v) => [v]),
          {
            fieldTypes: { v: 'DECIMAL' },
          },
        )[0],
      ),
    ).toBe(false);
    expect(isDenseKey(of([1, 2, 3]))).toBe(false);
  });
});

describe('judgeProbe', () => {
  it('derives containment from [total, matched]', () => {
    expect(judgeProbe([10, 10])).toEqual({
      total: 10,
      matched: 10,
      containment: 1,
    });
    expect(judgeProbe(['10', '9'])?.containment).toBe(0.9);
    // SUM over zero matching rows is NULL on every dialect
    expect(judgeProbe([10, null])).toEqual({
      total: 10,
      matched: 0,
      containment: 0,
    });
  });

  it('null when the probe decided nothing', () => {
    expect(judgeProbe(undefined)).toBeNull();
    expect(judgeProbe([0, null])).toBeNull();
    expect(judgeProbe(['abc', 1])).toBeNull();
    expect(judgeProbe([5])).toBeNull();
  });
});

describe('buildProbeSql', () => {
  const p = {
    fromTable: 'orders',
    fromField: 'customer_id',
    toTable: 'customers',
    toField: 'id',
  };

  it('ansi: double-quoted identifiers, membership by EXISTS, LIMIT 1000 inside', () => {
    expect(buildProbeSql(p, 'ansi', false)).toBe(
      'SELECT COUNT(*) AS total, SUM(CASE WHEN EXISTS (SELECT 1 FROM "customers" k WHERE k."id" = f.v) THEN 1 ELSE 0 END) AS matched FROM (SELECT DISTINCT "customer_id" AS v FROM "orders" WHERE "customer_id" IS NOT NULL LIMIT 1000) f',
    );
  });

  it('mysql: backticks; the text retry casts to CHAR (TEXT elsewhere)', () => {
    expect(buildProbeSql(p, 'mysql', false)).toContain(
      '`customers` k WHERE k.`id` = f.v',
    );
    expect(buildProbeSql(p, 'mysql', true)).toContain(
      'CAST(k.`id` AS CHAR) = CAST(f.v AS CHAR)',
    );
    expect(buildProbeSql(p, 'ansi', true)).toContain(
      'CAST(k."id" AS TEXT) = CAST(f.v AS TEXT)',
    );
  });

  it('doubles embedded quotes', () => {
    expect(quoteIdent('a"b', 'ansi')).toBe('"a""b"');
    expect(quoteIdent('a`b', 'mysql')).toBe('`a``b`');
  });
});

describe('planRelationProbes', () => {
  const customers = table('customers', [
    ['id', 'INTEGER', true],
    ['name', 'TEXT'],
  ]);
  const orders = table('orders', [
    ['id', 'INTEGER', true],
    ['customer_id', 'INTEGER'],
    ['amount', 'DECIMAL'],
  ]);

  it('"42" in a text FK finds the numeric key 42 (fk_values::_comparable)', () => {
    const plan = planRelationProbes(
      [
        customers,
        table('orders', [
          ['id', 'INTEGER', true],
          ['customer_ref', 'VARCHAR(20)'],
        ]),
      ],
      [],
      samplesOf([
        [
          'customers',
          ['id', 'name'],
          [
            [1, 'a'],
            [2, 'b'],
            [42, 'c'],
            [4, 'd'],
            [5, 'e'],
          ],
        ],
        [
          'orders',
          ['id', 'customer_ref'],
          [
            [1, '1'],
            [2, '2'],
            [3, '42'],
            [4, '4'],
            [5, '5'],
          ],
        ],
      ]),
    );
    const hit = plan.find((c) => c.fromField === 'customer_ref');
    expect(hit).toMatchObject({
      toTable: 'customers',
      affinity: 1,
      containmentSample: 1,
      confirmedBySample: true,
    });
  });

  it('" nm0000288" matches "nm0000288" once surrounding spaces are trimmed', () => {
    const person = table('person', [['person_id', 'TEXT', true]]);
    const cast = table('cast', [['cast_pid', 'TEXT']]);
    const plan = planRelationProbes(
      [person, cast],
      [],
      samplesOf([
        [
          'person',
          ['person_id'],
          ['nm0000288', 'nm0000289', 'nm0000290', 'nm0000291', 'nm0000292'].map(
            (v) => [v],
          ),
        ],
        [
          'cast',
          ['cast_pid'],
          [
            ' nm0000288',
            'nm0000289 ',
            'nm0000290',
            'nm0000291',
            'nm0000292',
          ].map((v) => [v]),
        ],
      ]),
    );
    expect(plan.map(pair)).toEqual(['cast.cast_pid→person.person_id']);
    expect(plan[0]).toMatchObject({
      reasonKey: 'values_only',
      confirmedBySample: true,
    });
  });

  it('a column of nothing but short values needs name affinity', () => {
    const comments = table('comments', [['id', 'INTEGER', true]]);
    const votes = table('votes', [
      ['id', 'INTEGER', true],
      ['vote_type_id', 'INTEGER'],
      ['comment_id', 'INTEGER'],
    ]);
    const plan = planRelationProbes(
      [comments, votes],
      [],
      samplesOf([
        ['comments', ['id'], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((v) => [v])],
        [
          'votes',
          ['id', 'vote_type_id', 'comment_id'],
          [
            [1, 1, 1],
            [2, 2, 2],
            [3, 3, 3],
            [4, 4, 4],
            [5, 5, 5],
          ],
        ],
      ]),
    );
    // VoteTypeId 1..16 sits inside comments.Id 1..20 by coincidence only,
    // and inside the table's own id just the same.
    expect(plan.map(pair)).toEqual(['votes.comment_id→comments.id']);
  });

  it('a label-word column needs name affinity', () => {
    const statuses = table('statuses', [['code', 'TEXT', true]]);
    const t = table('t', [
      ['id', 'INTEGER', true],
      ['status_name', 'TEXT'],
      ['customer_name', 'TEXT'],
    ]);
    const plan = planRelationProbes(
      [statuses, t],
      [],
      samplesOf([
        ['statuses', ['code'], ['A1', 'B2', 'C3', 'D4', 'E5'].map((v) => [v])],
        [
          't',
          ['id', 'status_name', 'customer_name'],
          [
            [1, 'A1', 'A1'],
            [2, 'B2', 'B2'],
            [3, 'C3', 'C3'],
            [4, 'D4', 'D4'],
            [5, 'E5', 'E5'],
          ],
        ],
      ]),
    );
    expect(plan.map(pair)).toEqual(['t.status_name→statuses.code']);
  });

  it('a dense integer key with no name affinity is refused', () => {
    const plan = planRelationProbes(
      [customers, table('orders', [['qty', 'INTEGER']])],
      [],
      samplesOf([
        ['customers', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
        ['orders', ['qty'], [1, 2, 3, 4, 5].map((v) => [v])],
      ]),
    );
    expect(plan).toEqual([]);
  });

  it('a dense integer key WITH name affinity is kept and flagged dense', () => {
    const plan = planRelationProbes(
      [customers, orders],
      [],
      samplesOf([
        ['customers', ['id'], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((v) => [v])],
        ['orders', ['customer_id'], [1, 2, 3, 4, 5].map((v) => [v])],
      ]),
    );
    expect(plan.map(pair)).toEqual(['orders.customer_id→customers.id']);
    expect(plan[0]).toMatchObject({
      denseKey: true,
      reasonKey: 'name_and_values',
    });
  });

  it('a self-reference (parent_id → own id) is allowed and needs no affinity', () => {
    const employees = table('employees', [
      ['id', 'INTEGER', true],
      ['parent_id', 'INTEGER'],
      ['manager_name', 'TEXT'],
    ]);
    const plan = planRelationProbes(
      [employees],
      [],
      samplesOf([
        [
          'employees',
          ['id', 'parent_id', 'manager_name'],
          [
            [1, null, 'x'],
            [2, 1, 'y'],
            [100, 2, null],
            [200, 100, null],
            [300, 200, null],
            [400, 300, null],
            [500, 400, null],
          ],
        ],
      ]),
    );
    expect(plan.map(pair)).toEqual(['employees.parent_id→employees.id']);
    expect(plan[0]).toMatchObject({
      selfReference: true,
      reasonKey: 'self_reference',
      denseKey: false,
    });
  });

  it('direction is FK → PK: primary keys are never the FK side', () => {
    const plan = planRelationProbes(
      [customers, orders],
      [],
      samplesOf([
        ['customers', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
        ['orders', ['customer_id'], [1, 2, 3, 4, 5].map((v) => [v])],
      ]),
    );
    expect(plan.map(pair)).toEqual(['orders.customer_id→customers.id']);
    expect(plan.every((c) => c.toField === 'id')).toBe(true);
  });

  it('a column already on the FK side of a stored edge is not offered again', () => {
    const plan = planRelationProbes(
      [customers, orders],
      [
        {
          fromTable: 'orders',
          fromField: 'customer_id',
          toTable: 'customers',
          toField: 'id',
        },
      ],
      samplesOf([
        ['customers', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
        ['orders', ['customer_id'], [1, 2, 3, 4, 5].map((v) => [v])],
      ]),
    );
    expect(plan).toEqual([]);
  });

  it('a pair stored in either direction is not repeated', () => {
    const plan = planRelationProbes(
      [customers, orders],
      [
        {
          fromTable: 'customers',
          fromField: 'id',
          toTable: 'orders',
          toField: 'customer_id',
        },
      ],
      samplesOf([
        ['customers', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
        ['orders', ['customer_id'], [1, 2, 3, 4, 5].map((v) => [v])],
      ]),
    );
    expect(plan.map(pair)).not.toContain('orders.customer_id→customers.id');
  });

  it('drops type families that cannot hold a foreign key', () => {
    const samples = samplesOf([
      ['customers', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
      ['orders', ['customer_id'], [1, 2, 3, 4, 5].map((v) => [v])],
    ]);
    for (const bad of ['DATE', 'DECIMAL(10,2)', 'BOOLEAN', 'BLOB']) {
      expect(
        planRelationProbes(
          [customers, table('orders', [['customer_id', bad]])],
          [],
          samples,
        ),
      ).toEqual([]);
    }
    // integer FK against a text key
    expect(
      planRelationProbes(
        [table('customers', [['id', 'TEXT', true]]), orders],
        [],
        samples,
      ),
    ).toEqual([]);
  });

  it('a text column of numeric values may pair an integer key', () => {
    const plan = planRelationProbes(
      [customers, table('orders', [['customer_id', 'VARCHAR(20)']])],
      [],
      samplesOf([
        ['customers', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
        ['orders', ['customer_id'], [1, 2, 3, 4, 5].map((v) => [v])],
      ]),
    );
    expect(plan.map(pair)).toEqual(['orders.customer_id→customers.id']);
  });

  it('a column of an unknown declared type reads its family off the sample', () => {
    const five = (vals: unknown[]) => vals.map((v) => [v]);
    const planWith = (fkValues: unknown[]) =>
      planRelationProbes(
        [customers, table('orders', [['customer_id', 'JSON']])],
        [],
        samplesOf([
          ['customers', ['id'], five([1, 2, 3, 4, 5])],
          ['orders', ['customer_id'], five(fkValues)],
        ]),
      );
    // integer-looking values → integer family → pairs the integer key
    expect(planWith([1, 2, 3, 4, 5]).map(pair)).toEqual([
      'orders.customer_id→customers.id',
    ]);
    // boolean / date / free-text samples never hold an integer key
    expect(planWith([true, false, true, false, true])).toEqual([]);
    expect(
      planWith(
        [1, 2, 3, 4, 5].map((d) => new Date(`2026-01-0${d}T00:00:00.000Z`)),
      ),
    ).toEqual([]);
    expect(planWith(['a', 'b', 'c', 'd', 'e'])).toEqual([]);
  });

  it('fewer than 5 non-null sample values on a side leaves the pair to the probe', () => {
    const plan = planRelationProbes(
      [customers, orders],
      [],
      samplesOf([
        ['customers', ['id'], [1, 2, 3].map((v) => [v])],
        ['orders', ['customer_id'], [1, 2, 3].map((v) => [v])],
      ]),
    );
    expect(plan.map(pair)).toEqual(['orders.customer_id→customers.id']);
    expect(plan[0]).toMatchObject({
      containmentSample: null,
      confirmedBySample: false,
    });
  });

  it('a poor sample drops the pair only when the whole key table was sampled', () => {
    const rows: Array<[string, string[], unknown[][]]> = [
      ['customers', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
      [
        'orders',
        ['id', 'customer_id', 'amount'],
        [
          [1, 1, 10],
          [2, 100, 20],
          [3, 200, 30],
          [4, 300, 40],
          [5, 400, 50],
        ],
      ],
    ];
    expect(
      planRelationProbes([customers, orders], [], samplesOf(rows)),
    ).toEqual([]);
    // Only the key table's sample is truncated: the poor sample can no
    // longer prove non-containment, so the pair goes to the probe.
    const truncated = planRelationProbes(
      [customers, orders],
      [],
      samplesOf(rows.map((r) => [r[0], r[1], r[2], r[0] !== 'customers'])),
    );
    expect(truncated.map(pair)).toEqual(['orders.customer_id→customers.id']);
    expect(truncated[0].confirmedBySample).toBe(false);
  });

  it('without a primary key, a >= 98%-unique column serves as the key', () => {
    const dims = table('customer_dim', [['code', 'TEXT']]);
    const plan = planRelationProbes(
      [dims, table('orders', [['customer_code', 'TEXT']])],
      [],
      samplesOf([
        [
          'customer_dim',
          ['code'],
          ['C1', 'C2', 'C3', 'C4', 'C5'].map((v) => [v]),
        ],
        [
          'orders',
          ['customer_code'],
          ['C1', 'C2', 'C3', 'C4', 'C5'].map((v) => [v]),
        ],
      ]),
    );
    expect(plan.map(pair)).toEqual(['orders.customer_code→customer_dim.code']);
  });

  it('unchecked fields and tables take no part', () => {
    const samples = samplesOf([
      ['customers', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
      ['orders', ['customer_id'], [1, 2, 3, 4, 5].map((v) => [v])],
    ]);
    expect(
      planRelationProbes(
        [customers, { ...orders, checked: false }],
        [],
        samples,
      ),
    ).toEqual([]);
    const hiddenField: SuggestTable = {
      ...orders,
      fields: orders.fields.map((f) =>
        f.fieldName === 'customer_id' ? { ...f, checked: false } : f,
      ),
    };
    expect(planRelationProbes([customers, hiddenField], [], samples)).toEqual(
      [],
    );
  });

  it('orders by affinity, then sample containment', () => {
    const regions = table('regions', [['id', 'INTEGER', true]]);
    const countries = table('countries', [['id', 'INTEGER', true]]);
    const cities = table('cities', [
      ['id', 'INTEGER', true],
      ['country_id', 'INTEGER'],
      ['region_id', 'INTEGER'],
    ]);
    const plan = planRelationProbes(
      [regions, countries, cities],
      [],
      samplesOf([
        ['regions', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
        ['countries', ['id'], [1, 2, 3, 4, 5].map((v) => [v]), false],
        [
          'cities',
          ['id', 'country_id', 'region_id'],
          [
            [1, 1, 1],
            [2, 2, 2],
            [3, 3, 3],
            [4, 4, 4],
            [5, 99, 5],
          ],
        ],
      ]),
    );
    // both affinity 1; region_id's sample is fully contained, country_id's is not
    expect(plan.map(pair)).toEqual([
      'cities.region_id→regions.id',
      'cities.country_id→countries.id',
    ]);
    expect(plan[1].confirmedBySample).toBe(false);
  });

  it('a two-word name out-ranks a one-word name', () => {
    const plan = planRelationProbes(
      [
        table('order_items', [['id', 'INTEGER', true]]),
        table('items', [['id', 'INTEGER', true]]),
        table('lines', [
          ['id', 'INTEGER', true],
          ['order_item_id', 'INTEGER'],
        ]),
      ],
      [],
      samplesOf([
        ['order_items', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
        ['items', ['id'], [1, 2, 3, 4, 5].map((v) => [v])],
        ['lines', ['order_item_id'], [1, 2, 3, 4, 5].map((v) => [v])],
      ]),
    );
    expect(plan[0]).toMatchObject({
      fromField: 'order_item_id',
      toTable: 'order_items',
      affinity: 2,
    });
    expect(plan[1]).toMatchObject({ toTable: 'items', affinity: 1 });
  });
});

describe('buildRelationSuggestions', () => {
  const base: RelationCandidate = {
    fromTable: 'orders',
    fromField: 'customer_id',
    toTable: 'customers',
    toField: 'id',
    affinity: 1,
    containmentSample: null,
    selfReference: false,
    denseKey: false,
    confirmedBySample: false,
    reasonKey: 'name_and_values',
  };

  it('the highest-affinity pair of one FK column is the default, the rest compete', () => {
    const out = buildRelationSuggestions([
      confirmed({ ...base, toTable: 'customer_dim' }, 0.95),
      confirmed({ ...base, toTable: 'customer_archive', affinity: 2 }, 0.96),
      confirmed(base, 1),
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({
      to_table: 'customer_archive',
      default: true,
      confidence: 'high',
      containment_source: 'probe',
    });
    expect(out[0].competing).toEqual([
      { to_table: 'customers', to_field: 'id', containment: 1 },
      { to_table: 'customer_dim', to_field: 'id', containment: 0.95 },
    ]);
    expect(out[1]).toMatchObject({ to_table: 'customers', default: false });
    expect(out[1].competing).toBeUndefined();
    expect(out[2]).toMatchObject({ to_table: 'customer_dim', default: false });
  });

  it('dense keys and value-only matches are medium confidence', () => {
    const dense = buildRelationSuggestions([
      confirmed({ ...base, denseKey: true }, 1),
    ])[0];
    expect(dense.confidence).toBe('medium');
    const valuesOnly = buildRelationSuggestions([
      confirmed(
        { ...base, affinity: 0, reasonKey: 'values_only', toTable: 'x' },
        1,
        'sample',
      ),
    ])[0];
    expect(valuesOnly.confidence).toBe('medium');
    expect(valuesOnly.containment_source).toBe('sample');
    const selfRef = buildRelationSuggestions([
      confirmed(
        {
          ...base,
          fromTable: 'employees',
          fromField: 'parent_id',
          toTable: 'employees',
          selfReference: true,
          reasonKey: 'self_reference',
        },
        1,
        'sample',
      ),
    ])[0];
    expect(selfRef).toMatchObject({
      confidence: 'high',
      self_reference: true,
      reason_key: 'self_reference',
    });
  });

  it('keeps FK columns apart and rounds containment to 4 places', () => {
    const out = buildRelationSuggestions([
      confirmed(base, 1 / 3),
      confirmed({ ...base, fromField: 'region_id', toTable: 'regions' }, 1),
    ]);
    expect(out.map((s) => s.from_field)).toEqual(['customer_id', 'region_id']);
    expect(out[0].containment).toBe(0.3333);
  });
});
