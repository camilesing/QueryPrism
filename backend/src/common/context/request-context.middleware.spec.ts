// RequestContextMiddleware spec — the ALS scope every tenant-scoped read
// depends on is opened here, once per request, with the raw Accept-Language
// header attached so the login page (no user yet) can still be localized.
import type { Request, Response } from 'express';
import {
  RequestContext,
  RequestContextMiddleware,
  requestContextStorage,
} from './request-context';

const middleware = new RequestContextMiddleware();
const res = {} as Response;

function run(headers: Record<string, string | string[] | undefined>) {
  const seen: unknown[] = [];
  middleware.use({ headers } as unknown as Request, res, () => {
    seen.push(requestContextStorage.getStore());
  });
  return seen;
}

describe('RequestContextMiddleware.use', () => {
  it('runs next() inside a fresh store carrying the Accept-Language header', () => {
    const [store] = run({ 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' });
    expect(store).toEqual({ acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8' });
    // Only the header is pre-attached: no user before the JWT guard runs.
    expect(RequestContext.getUser()).toBeUndefined();
  });

  it('leaves acceptLanguage undefined when the header is absent', () => {
    const [store] = run({});
    expect(store).toEqual({ acceptLanguage: undefined });
    expect(Object.keys(store as object)).toEqual(['acceptLanguage']);
  });

  it('keeps a repeated header (string[]) as-is for the resolver to split', () => {
    const [store] = run({ 'accept-language': ['zh-CN', 'en'] });
    expect(store).toEqual({ acceptLanguage: ['zh-CN', 'en'] });
  });

  it('the scope ends with next(): nothing leaks to the caller or the next request', () => {
    expect(requestContextStorage.getStore()).toBeUndefined();
    run({ 'accept-language': 'en' });
    expect(requestContextStorage.getStore()).toBeUndefined();
    const [first, second] = [
      ...run({ 'accept-language': 'en' }),
      ...run({ 'accept-language': 'zh-CN' }),
    ];
    expect(first).not.toBe(second);
    expect(second).toEqual({ acceptLanguage: 'zh-CN' });
  });
});
