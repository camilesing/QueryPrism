import { domainGateCheck } from './filter-domain-gate';
import { loadEnumDomains } from '../semantic/enum-domains';

jest.mock('../semantic/enum-domains', () => ({ loadEnumDomains: jest.fn() }));
const load = loadEnumDomains as jest.Mock;

const base = {
  prisma: {} as never,
  logger: { warn: jest.fn() } as never,
  datasourceId: 5,
  tableNames: ['orders'],
  engine: 'MySQL' as const,
  sql: "SELECT id FROM orders WHERE status = 'paidd'",
  userText: (v: { column: string; literal: string }) =>
    `${v.column}=${v.literal}`,
};

describe('filter-domain-gate · domainGateCheck', () => {
  beforeEach(() => load.mockReset());

  it('passes (null) without querying the verifier when the tables have no cached domains', async () => {
    load.mockResolvedValue([]);
    expect(await domainGateCheck(base)).toBeNull();
    expect(load).toHaveBeenCalledWith(base.prisma, 5, ['orders'], base.logger);
  });

  it('returns the user text and the LLM feedback with the closest values on a violation', async () => {
    load.mockResolvedValue([
      {
        tableName: 'orders',
        fieldName: 'status',
        values: ['paid', 'shipped', 'cancelled'],
      },
    ]);
    const hit = await domainGateCheck(base);
    expect(hit).not.toBeNull();
    expect(hit?.cause).toBe('status=paidd');
    expect(hit?.error).toContain('paidd');
    // the feedback names the nearest valid value as its own token, not merely
    // as a prefix of the bad literal
    expect(hit?.error).toMatch(/paid(?!d)/);
  });

  it('passes when every literal is in its domain', async () => {
    load.mockResolvedValue([
      { tableName: 'orders', fieldName: 'status', values: ['paid', 'shipped'] },
    ]);
    expect(
      await domainGateCheck({
        ...base,
        sql: "SELECT id FROM orders WHERE status IN ('paid', 'shipped')",
      }),
    ).toBeNull();
  });

  it('fails open (null) on a statement it cannot parse', async () => {
    load.mockResolvedValue([
      { tableName: 'orders', fieldName: 'status', values: ['paid'] },
    ]);
    expect(
      await domainGateCheck({ ...base, sql: 'NOT SQL AT ALL' }),
    ).toBeNull();
  });
});
