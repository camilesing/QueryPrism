// Pure policy tests for external metadata sync (MetaDataImprove M5).
import {
  authHeaders,
  extractSyncRows,
  isValidAuth,
  isValidCron,
  isValidEndpoint,
  syncErrorText,
} from './metadata-sync-policy';

describe('metadata-sync policy', () => {
  it('accepts only http(s) endpoints', () => {
    expect(isValidEndpoint('https://meta.example.com/rows')).toBe(true);
    expect(isValidEndpoint('http://127.0.0.1:9000/rows')).toBe(true);
    expect(isValidEndpoint('ftp://meta.example.com/rows')).toBe(false);
    expect(isValidEndpoint('file:///etc/passwd')).toBe(false);
    expect(isValidEndpoint('not a url')).toBe(false);
  });

  it('rejects link-local and cloud-metadata endpoints', () => {
    expect(isValidEndpoint('http://169.254.169.254/latest/meta-data')).toBe(
      false,
    );
    expect(isValidEndpoint('http://169.254.1.1/rows')).toBe(false);
    expect(isValidEndpoint('http://[fe80::1]/rows')).toBe(false);
    expect(isValidEndpoint('http://[fd00:ec2::254]/latest')).toBe(false);
    // IPv4-mapped IPv6 literal of the link-local address (bypassed the prefix check)
    expect(isValidEndpoint('http://[::ffff:169.254.169.254]/latest')).toBe(
      false,
    );
    expect(isValidEndpoint('http://[::ffff:a9fe:a9fe]/latest')).toBe(false);
    // Alibaba Cloud IMDS
    expect(isValidEndpoint('http://100.100.100.200/latest/meta-data')).toBe(
      false,
    );
    expect(
      isValidEndpoint('http://metadata.google.internal/computeMetadata'),
    ).toBe(false);
    expect(isValidEndpoint('http://0.0.0.0:9000/rows')).toBe(false);
  });

  it('validates cron expressions', () => {
    expect(isValidCron('0 3 * * *')).toBe(true);
    expect(isValidCron('*/5 * * * *')).toBe(true);
    expect(isValidCron('not-a-cron')).toBe(false);
    expect(isValidCron('')).toBe(false);
  });

  it('validates the auth shape', () => {
    expect(isValidAuth(null)).toBe(true);
    expect(isValidAuth(undefined)).toBe(true);
    expect(isValidAuth({})).toBe(true);
    expect(isValidAuth({ token: 'abc' })).toBe(true);
    expect(isValidAuth({ headers: { 'X-Key': 'v' } })).toBe(true);
    expect(isValidAuth({ token: 1 })).toBe(false);
    expect(isValidAuth({ headers: { 'X-Key': 1 } })).toBe(false);
    expect(isValidAuth({ headers: 'nope' })).toBe(false);
    expect(isValidAuth([])).toBe(false);
  });

  it('merges headers and a bearer token', () => {
    expect(
      authHeaders({
        token: ' abc ',
        headers: { 'X-API-Key': 'k', '': 'drop' },
      }),
    ).toEqual({ Authorization: 'Bearer abc', 'X-API-Key': 'k' });
    expect(authHeaders(null)).toEqual({});
  });

  it('unwraps arrays, {data} and {rows}, rejecting other payloads', () => {
    expect(extractSyncRows([{ a: 1 }])).toEqual([{ a: 1 }]);
    expect(extractSyncRows({ data: [{ a: 1 }] })).toEqual([{ a: 1 }]);
    expect(extractSyncRows({ rows: [{ a: 1 }] })).toEqual([{ a: 1 }]);
    expect(extractSyncRows({ data: 'no' })).toBeNull();
    expect(extractSyncRows({ nope: [] })).toBeNull();
    expect(extractSyncRows(null)).toBeNull();
    expect(extractSyncRows('[]')).toBeNull();
  });

  it('truncates long error text', () => {
    const text = syncErrorText(new Error('x'.repeat(2000)));
    expect(text.length).toBe(1000);
    expect(text.endsWith('...')).toBe(true);
    expect(syncErrorText('short')).toBe('short');
  });
});
