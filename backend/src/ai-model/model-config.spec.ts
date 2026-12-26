// model-config spec — the advanced-parameter rules of an AI model (MODEL-06).
import { BadRequestException } from '@nestjs/common';
import { normalizeModelConfig, validApiDomain } from './model-config';

const bad = (raw: unknown) =>
  expect(() => normalizeModelConfig(raw)).toThrow(BadRequestException);

describe('normalizeModelConfig (MODEL-06)', () => {
  it('passes the form rows and an object through unchanged', () => {
    const rows = [
      { key: 'temperature', name: '温度', val: '0.7' },
      { key: 'max_tokens', name: '', val: 2048 },
      { key: 'some_vendor_flag', name: '', val: { nested: true } },
      { key: 'top_k' }, // no value yet: allowed
    ];
    expect(normalizeModelConfig(rows)).toBe(rows);
    const obj = { temperature: 0.7, extra_body: { enable_search: true } };
    expect(normalizeModelConfig(obj)).toBe(obj);
  });

  it('refuses temperature outside 0..2 and top_p outside 0..1', () => {
    for (const t of ['-1', '3', -1, 2.5, 'abc', '']) {
      bad([{ key: 'temperature', val: t }]);
    }
    expect(
      normalizeModelConfig([{ key: 'temperature', val: '2' }]),
    ).toHaveLength(1);
    bad({ temperature: -1 });
    bad({ top_p: 1.2 });
    bad({ top_p: -0.1 });
  });

  it('refuses a non-positive or fractional max_tokens', () => {
    for (const v of ['0', 0, -5, '1.5', 'abc']) {
      bad([{ key: 'max_tokens', val: v }]);
    }
    bad({ max_completion_tokens: 0 });
    expect(normalizeModelConfig({ max_tokens: 1 })).toEqual({ max_tokens: 1 });
  });

  it('refuses an extra_body that is not a JSON object', () => {
    bad([{ key: 'extra_body', val: '{not json' }]);
    bad([{ key: 'extra_body', val: '[1,2]' }]);
    bad({ extra_body: 'plain text' });
    bad({ extra_body: 42 });
    expect(
      normalizeModelConfig([{ key: 'extra_body', val: '{"a":1}' }]),
    ).toEqual([{ key: 'extra_body', val: '{"a":1}' }]);
  });

  it('validApiDomain: blank clears, http(s) kept verbatim, anything else is a 400 (MODEL-08)', () => {
    expect(validApiDomain('')).toBeNull();
    expect(validApiDomain('   ')).toBeNull();
    expect(validApiDomain(' https://api.x.com/v1 ')).toBe(
      'https://api.x.com/v1',
    );
    expect(validApiDomain('http://127.0.0.1:3000/api/v1/')).toBe(
      'http://127.0.0.1:3000/api/v1/',
    );
    for (const bad of [
      'ftp://x',
      'file:///etc/passwd',
      'not-a-url',
      'javascript:alert(1)',
    ]) {
      expect(() => validApiDomain(bad)).toThrow(BadRequestException);
    }
  });

  it('refuses a shape that is neither rows nor an object', () => {
    bad('string');
    bad(42);
    bad(null);
    bad([{ name: 'no key', val: 1 }]);
    bad([{ key: '', val: 1 }]);
    bad([{ key: 'ok', val: 1 }, 'junk']);
  });
});
