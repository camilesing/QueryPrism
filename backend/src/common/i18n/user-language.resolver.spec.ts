// UserLanguageResolver spec — the first link of the request language chain
// (user profile → Accept-Language → 'en'). It must hand off (undefined)
// whenever the stored language is unusable so nestjs-i18n falls through to
// the next resolver; it must never guess.
import { requestContextStorage } from '../context/request-context';
import { UserLanguageResolver } from './user-language.resolver';

function resolveAs(language: string | undefined): string | undefined {
  const resolver = new UserLanguageResolver();
  return requestContextStorage.run(
    { user: { id: 7, account: 'u', oid: 1, language: language ?? '' } },
    // Guards/filters call resolvers without an ExecutionContext.
    () => resolver.resolve(undefined),
  );
}

describe('UserLanguageResolver', () => {
  it('returns the normalized stored language of the signed-in user', () => {
    expect(resolveAs('zh-CN')).toBe('zh-CN');
    expect(resolveAs('en')).toBe('en');
    // header-style / underscore spellings normalize the same way
    expect(resolveAs('zh_CN')).toBe('zh-CN');
    expect(resolveAs('en-US')).toBe('en');
    expect(resolveAs(' ZH ')).toBe('zh-CN');
  });

  it('hands off (undefined) when there is no user in the request context', () => {
    expect(requestContextStorage.getStore()).toBeUndefined();
    expect(new UserLanguageResolver().resolve()).toBeUndefined();
  });

  it.each([
    ['unsupported tag', 'fr'],
    ['empty', ''],
    ['whitespace', '   '],
    ['undefined', undefined],
  ])(
    'hands off (undefined) for an unusable stored language: %s',
    (_label, language) => {
      expect(resolveAs(language)).toBeUndefined();
    },
  );
});
