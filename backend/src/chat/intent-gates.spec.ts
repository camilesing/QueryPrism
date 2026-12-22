// intent-gates spec — the merged deterministic intent-stage call: switches,
// dialect guard and the first-hit-wins order, against mocked gate modules.
import { deterministicIntentGates } from './intent-gates';
import { domainGateCheck } from './filter-domain-gate';
import { fanoutGateCheck } from './join-fanout-gate';

jest.mock('./filter-domain-gate', () => ({ domainGateCheck: jest.fn() }));
jest.mock('./join-fanout-gate', () => ({ fanoutGateCheck: jest.fn() }));

const base = () => ({
  prisma: {} as never,
  logger: { warn: jest.fn() } as never,
  datasourceService: { withConnection: jest.fn() } as never,
  datasourceId: 1,
  sampleRows: 50,
  tableNames: ['orders'],
  dsType: 'mysql',
  sql: 'SELECT 1',
  relationEdges: [],
  tables: [],
  domainUserText: () => 'd',
  fanoutUserText: () => 'f',
});

describe('deterministicIntentGates', () => {
  beforeEach(() => {
    (domainGateCheck as jest.Mock).mockReset();
    (fanoutGateCheck as jest.Mock).mockReset();
  });

  it('runs nothing when both switches are off', async () => {
    await expect(
      deterministicIntentGates({
        ...base(),
        domainEnabled: false,
        fanoutEnabled: false,
      }),
    ).resolves.toBeNull();
    expect(domainGateCheck).not.toHaveBeenCalled();
    expect(fanoutGateCheck).not.toHaveBeenCalled();
  });

  it('an unknown datasource type has no dialect → nothing runs', async () => {
    await expect(
      deterministicIntentGates({
        ...base(),
        dsType: 'excel?',
        domainEnabled: true,
        fanoutEnabled: true,
      }),
    ).resolves.toBeNull();
  });

  it('a domain hit wins and the fan-out gate is not consulted', async () => {
    (domainGateCheck as jest.Mock).mockResolvedValue({
      cause: 'c',
      error: 'e',
      violations: [{ table: 't', column: 'c', literal: 'l', candidates: [] }],
    });
    const hit = await deterministicIntentGates({
      ...base(),
      domainEnabled: true,
      fanoutEnabled: true,
    });
    expect(hit).toMatchObject({
      gate: 'filter_value_domain',
      cause: 'c',
      error: 'e',
    });
    expect(fanoutGateCheck).not.toHaveBeenCalled();
  });

  it('otherwise the fan-out gate runs with the merged inputs and sampler', async () => {
    (domainGateCheck as jest.Mock).mockResolvedValue(null);
    (fanoutGateCheck as jest.Mock).mockResolvedValue({
      cause: 'fc',
      error: 'fe',
      violations: [],
    });
    const o = { ...base(), domainEnabled: true, fanoutEnabled: true };
    const hit = await deterministicIntentGates(o);
    expect(hit).toEqual({ gate: 'join_fanout', cause: 'fc', error: 'fe' });
    expect(fanoutGateCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        datasourceId: 1,
        engine: 'MySQL',
        sql: 'SELECT 1',
        tables: [],
        userText: o.fanoutUserText,
      }),
    );
    // the sampler goes through withConnection with the configured row cap
    const passed = (fanoutGateCheck as jest.Mock).mock.calls[0][0] as {
      sampleOf: (t: string) => Promise<unknown>;
    };
    (o.datasourceService.withConnection as jest.Mock).mockResolvedValue([[1]]);
    await passed.sampleOf('orders');
    expect(o.datasourceService.withConnection).toHaveBeenCalledWith(
      1,
      expect.any(Function),
    );
  });
});
