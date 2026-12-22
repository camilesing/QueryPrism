// TableRelationSuggestService spec — the I/O half of relation suggestion
// against a mocked connector: one sampling pass, sample-settled pairs cost no
// probe, the probe budget and the text retry. The planner itself is covered by
// table-relation-suggest.spec.
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { resolveEmbeddingConfig } from '../common/config/embedding-config';
import { tr } from '../common/i18n/translate';
import { runAs } from '../testing/request-context';
import { TableRelationSuggestService } from './table-relation-suggest.service';

jest.mock('../common/config/embedding-config', () => ({
  resolveEmbeddingConfig: jest.fn(),
}));

const CFG = { semanticProposalSampleRows: 200, relationSuggestMaxProbes: 200 };
const OID = 7;

type Field = {
  id: number;
  fieldName: string;
  fieldType: string | null;
  isPrimaryKey: boolean;
  fieldIndex: number | null;
  checked: boolean;
};
type Table = {
  id: number;
  tableName: string;
  checked: boolean;
  fields: Field[];
};

function field(
  id: number,
  fieldName: string,
  fieldType: string,
  isPrimaryKey = false,
): Field {
  return {
    id,
    fieldName,
    fieldType,
    isPrimaryKey,
    fieldIndex: null,
    checked: true,
  };
}

const customers: Table = {
  id: 1,
  tableName: 'customers',
  checked: true,
  fields: [field(11, 'id', 'INTEGER', true), field(12, 'name', 'TEXT')],
};
const orders: Table = {
  id: 2,
  tableName: 'orders',
  checked: true,
  fields: [
    field(21, 'id', 'INTEGER', true),
    field(22, 'customer_id', 'INTEGER'),
    field(23, 'region_id', 'INTEGER'),
  ],
};
const regions: Table = {
  id: 3,
  tableName: 'regions',
  checked: true,
  fields: [field(31, 'id', 'INTEGER', true)],
};

type Connector = {
  getTableSampleData: jest.Mock;
  getFields: jest.Mock;
  execSql: jest.Mock;
};

function makeSut(
  opts: {
    tables?: Table[];
    type?: string;
    tableRelation?: unknown;
  } = {},
) {
  const connector: Connector = {
    getTableSampleData: jest.fn(),
    getFields: jest.fn(),
    execSql: jest.fn(),
  };
  const datasourceService = {
    findOne: jest.fn().mockResolvedValue({
      id: 1,
      type: opts.type ?? 'postgresql',
      tableRelation: opts.tableRelation ?? null,
      tables: opts.tables ?? [customers, orders],
    }),
    withConnection: jest.fn((_id: number, fn: (c: Connector) => unknown) =>
      fn(connector),
    ),
  };
  const service = new TableRelationSuggestService(
    {} as never,
    datasourceService as never,
  );
  return { service, connector, datasourceService };
}

/** The common fixture: customers.id holds 1..5; orders.customer_id holds
 *  `customerIds` (and orders.region_id the same values). orders' sample is
 *  column-aligned `[id, customer_id, region_id]`. */
function wire(
  connector: Connector,
  customerIds: number[],
  overrides: Record<string, unknown[][]> = {},
) {
  connector.getTableSampleData.mockImplementation((name: string) =>
    Promise.resolve(
      overrides[name] ??
        (name === 'customers'
          ? customerIds.map((v, i) => [i + 1, 'x'])
          : customerIds.map((v, i) => [i + 1, v, v])),
    ),
  );
}

const probe = (connector: Connector, total: string, matched: string) =>
  connector.execSql.mockResolvedValue({
    columns: ['total', 'matched'],
    rows: [[total, matched]],
  });

const suggest = (s: TableRelationSuggestService) =>
  runAs(OID, () => s.suggest(1));
const pairs = (r: {
  suggestions: Array<{ from_field: string; to_table: string }>;
}) => r.suggestions.map((s) => `${s.from_field}→${s.to_table}`);

/** Poor containment (1/5) without being "all short" — a pair the sample can
 *  only leave to the probe when the key table's sample is truncated. */
const POOR = [1, 100, 200, 300, 400];

describe('TableRelationSuggestService.suggest', () => {
  beforeEach(() => {
    (resolveEmbeddingConfig as jest.Mock).mockResolvedValue({ ...CFG });
  });

  it('needs a request context', async () => {
    const { service } = makeSut();
    await expect(service.suggest(1)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it("propagates the datasource service's 404 for another workspace", async () => {
    const { service, datasourceService } = makeSut();
    datasourceService.findOne.mockRejectedValue(new NotFoundException('nope'));
    await expect(suggest(service)).rejects.toBeInstanceOf(NotFoundException);
    expect(datasourceService.withConnection).not.toHaveBeenCalled();
  });

  it('samples every checked table once, inside ONE connection session', async () => {
    const { service, connector, datasourceService } = makeSut();
    wire(connector, [1, 2, 3, 4, 5]);
    await suggest(service);
    expect(datasourceService.withConnection).toHaveBeenCalledTimes(1);
    expect(
      connector.getTableSampleData.mock.calls
        .map((c: unknown[]) => c[0])
        .sort(),
    ).toEqual(['customers', 'orders']);
    expect(
      connector.getTableSampleData.mock.calls.every((c) => c[1] === 200),
    ).toBe(true);
  });

  it('a pair the sample settled costs no probe', async () => {
    const { service, connector } = makeSut();
    wire(connector, [1, 2, 3, 4, 5]);
    const res = await suggest(service);
    expect(connector.execSql).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      probed: 0,
      truncated: false,
      datasource_id: 1,
    });
    // region_id has no regions table here and its values are all short
    expect(pairs(res)).toEqual(['customer_id→customers']);
    expect(res.suggestions[0]).toMatchObject({
      to_field: 'id',
      containment_source: 'sample',
      containment: 1,
      default: true,
      // tr() is scoped to the request locale: resolve the expected text
      // under the same runAs the service ran in, not under the spec's ambient
      // (English) context — otherwise the two sides drift.
      reason: await runAs(OID, () =>
        Promise.resolve(
          tr('datasource.relation.suggest_reason_name_and_values'),
        ),
      ),
    });
  });

  it('probes an undecided pair and keeps it only at >= 0.9', async () => {
    const { service, connector } = makeSut();
    // customers' whole content did NOT fit the sample → a poor sample may not drop
    wire(connector, POOR, {
      customers: Array.from({ length: 200 }, (_, i) => [i + 1, 'x']),
    });
    probe(connector, '10', '10');
    const ok = await suggest(service);
    expect(ok.probed).toBe(1);
    expect(pairs(ok)).toEqual(['customer_id→customers']);
    expect(ok.suggestions[0]).toMatchObject({
      containment_source: 'probe',
      containment: 1,
    });

    probe(connector, '10', '5');
    const no = await suggest(service);
    expect(no.probed).toBe(1);
    expect(no.suggestions).toEqual([]);
  });

  it('retries once with both sides cast to text when the statement fails', async () => {
    const { service, connector } = makeSut();
    wire(connector, POOR, {
      customers: Array.from({ length: 200 }, (_, i) => [i + 1, 'x']),
    });
    connector.execSql
      .mockRejectedValueOnce(
        new Error('operator does not exist: integer = text'),
      )
      .mockResolvedValueOnce({
        columns: ['total', 'matched'],
        rows: [['10', '10']],
      });
    const res = await suggest(service);
    expect(pairs(res)).toEqual(['customer_id→customers']);
    expect(connector.execSql).toHaveBeenCalledTimes(2);
    expect(connector.execSql.mock.calls[0][0]).not.toContain('CAST(');
    expect(connector.execSql.mock.calls[1][0]).toContain(
      'CAST(k."id" AS TEXT) = CAST(f.v AS TEXT)',
    );
    expect(res.probed).toBe(1);
  });

  it('retries as text when a text FK against an integer key matched nothing', async () => {
    const textOrders: Table = {
      ...orders,
      fields: orders.fields.map((f) =>
        f.fieldName === 'customer_id' ? { ...f, fieldType: 'VARCHAR(20)' } : f,
      ),
    };
    const { service, connector } = makeSut({ tables: [customers, textOrders] });
    wire(connector, POOR, {
      customers: Array.from({ length: 200 }, (_, i) => [i + 1, 'x']),
    });
    connector.execSql
      .mockResolvedValueOnce({
        columns: ['total', 'matched'],
        rows: [['10', '0']],
      })
      .mockResolvedValueOnce({
        columns: ['total', 'matched'],
        rows: [['10', '9']],
      });
    const res = await suggest(service);
    expect(res.suggestions[0]).toMatchObject({ containment: 0.9 });
    expect(connector.execSql.mock.calls[1][0]).toContain('CAST(');
  });

  it('does not retry when the families match and the probe simply said no', async () => {
    const { service, connector } = makeSut();
    wire(connector, POOR, {
      customers: Array.from({ length: 200 }, (_, i) => [i + 1, 'x']),
    });
    probe(connector, '10', '0');
    await suggest(service);
    expect(connector.execSql).toHaveBeenCalledTimes(1);
  });

  it('stops at relation.suggest_max_probes and reports truncated', async () => {
    (resolveEmbeddingConfig as jest.Mock).mockResolvedValue({
      ...CFG,
      relationSuggestMaxProbes: 1,
    });
    const { service, connector } = makeSut({
      tables: [customers, orders, regions],
    });
    // both customer_id and region_id need a probe: poor samples, truncated keys
    connector.getTableSampleData.mockImplementation((name: string) =>
      Promise.resolve(
        name === 'orders'
          ? POOR.map((v, i) => [i + 1, v, v])
          : Array.from({ length: 200 }, (_, i) => [i + 1, 'x']),
      ),
    );
    probe(connector, '10', '10');
    const res = await suggest(service);
    expect(res.probed).toBe(1);
    expect(res.truncated).toBe(true);
    expect(res.suggestions).toHaveLength(1);
  });

  it('quotes identifiers the MySQL way for a MySQL datasource', async () => {
    const { service, connector } = makeSut({ type: 'mysql' });
    wire(connector, POOR, {
      customers: Array.from({ length: 200 }, (_, i) => [i + 1, 'x']),
    });
    probe(connector, '10', '10');
    await suggest(service);
    expect(connector.execSql.mock.calls[0][0]).toContain(
      '`customers` k WHERE k.`id` = f.v',
    );
  });

  it('never offers a pair that is already stored, in either direction', async () => {
    const { service, connector } = makeSut({
      tableRelation: [
        {
          fromTable: 'orders',
          fromField: 'customer_id',
          toTable: 'customers',
          toField: 'id',
        },
      ],
    });
    wire(connector, [1, 2, 3, 4, 5]);
    const res = await suggest(service);
    expect(res.suggestions.map((s) => s.from_field)).not.toContain(
      'customer_id',
    );
  });

  it('a table whose sample fails still gets probed by declared type', async () => {
    const { service, connector } = makeSut();
    wire(connector, [1, 2, 3, 4, 5]);
    connector.getTableSampleData.mockImplementation((name: string) =>
      name === 'customers'
        ? Promise.reject(new Error('permission denied'))
        : Promise.resolve([1, 2, 3, 4, 5].map((v, i) => [i + 1, v, v])),
    );
    probe(connector, '10', '9');
    const res = await suggest(service);
    expect(res.probed).toBe(1);
    expect(pairs(res)).toEqual(['customer_id→customers']);
  });

  it('re-aligns the sample on the live columns when the stored metadata is stale', async () => {
    const { service, connector } = makeSut();
    wire(connector, [1, 2, 3, 4, 5], {
      customers: [1, 2, 3, 4, 5].map((v) => [v, 'x', 'y']),
    });
    connector.getFields.mockResolvedValue([
      {
        fieldName: 'id',
        fieldType: 'INTEGER',
        fieldComment: null,
        isPrimaryKey: true,
        fieldIndex: 1,
      },
      {
        fieldName: 'name',
        fieldType: 'TEXT',
        fieldComment: null,
        isPrimaryKey: false,
        fieldIndex: 2,
      },
      {
        fieldName: 'email',
        fieldType: 'TEXT',
        fieldComment: null,
        isPrimaryKey: false,
        fieldIndex: 3,
      },
    ]);
    const res = await suggest(service);
    expect(connector.getFields).toHaveBeenCalledWith('customers');
    expect(pairs(res)).toEqual(['customer_id→customers']);
  });

  it('skips an unchecked table entirely', async () => {
    const { service, connector } = makeSut({
      tables: [customers, { ...orders, checked: false }],
    });
    wire(connector, [1, 2, 3, 4, 5]);
    const res = await suggest(service);
    expect(connector.getTableSampleData).toHaveBeenCalledTimes(1);
    expect(res.suggestions).toEqual([]);
  });
});
