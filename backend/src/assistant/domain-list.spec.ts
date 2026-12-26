import { BadRequestException } from '@nestjs/common';
import {
  assertDomainList,
  invalidDomainEntry,
  splitDomainList,
} from './domain-list';

describe('assistant domain list (EMBAPP-06)', () => {
  it('splits on commas / semicolons and drops blanks', () => {
    expect(
      splitDomainList('https://a.com, https://b.com;https://c.com'),
    ).toEqual(['https://a.com', 'https://b.com', 'https://c.com']);
    expect(splitDomainList(' , ; ')).toEqual([]);
  });

  it('accepts http(s) origins with a port, IPv6 and several entries', () => {
    for (const ok of [
      'https://ok.example',
      'http://localhost:5173',
      'https://[::1]:3000',
      'https://ok.example, http://b.example:8080',
      'HTTPS://OK.EXAMPLE',
    ]) {
      expect(invalidDomainEntry(ok)).toBeNull();
      expect(() => assertDomainList(ok)).not.toThrow();
    }
  });

  it('refuses the entries the form refuses, naming the first one', () => {
    expect(invalidDomainEntry('https://ok.example,bad domain!')).toBe(
      'bad domain!',
    );
    expect(invalidDomainEntry('["javascript:alert(1)"]')).toBe(
      '["javascript:alert(1)"]',
    );
    expect(invalidDomainEntry('javascript:alert(1)')).toBe(
      'javascript:alert(1)',
    );
    expect(invalidDomainEntry('ftp://x.com')).toBe('ftp://x.com');
    expect(invalidDomainEntry('https://a.com/')).toBe('https://a.com/');
    expect(invalidDomainEntry('https://a.com/path')).toBe('https://a.com/path');
    expect(invalidDomainEntry('')).toBe('');
    expect(invalidDomainEntry(' , ')).toBe('');
    expect(() => assertDomainList('https://a.com, bad domain!')).toThrow(
      BadRequestException,
    );
  });

  it('lets null / undefined through (clear / not sent)', () => {
    expect(() => assertDomainList(null)).not.toThrow();
    expect(() => assertDomainList(undefined)).not.toThrow();
  });
});
