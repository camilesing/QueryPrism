import { connectTimeoutMs } from './connect-timeout';

describe('connectTimeoutMs', () => {
  it('uses the configured seconds', () => {
    expect(connectTimeoutMs({ timeout: 5 })).toBe(5000);
    expect(connectTimeoutMs({ timeout: '8' })).toBe(8000);
  });

  it('falls back to 30 s and clamps out-of-range values', () => {
    expect(connectTimeoutMs({})).toBe(30000);
    expect(connectTimeoutMs({ timeout: 'abc' })).toBe(30000);
    expect(connectTimeoutMs({ timeout: 0 })).toBe(30000);
    expect(connectTimeoutMs({ timeout: -3 })).toBe(30000);
    expect(connectTimeoutMs({ timeout: 0.2 })).toBe(1000);
    expect(connectTimeoutMs({ timeout: 9999 })).toBe(300000);
  });
});
