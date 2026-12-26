import { interpolate } from './interpolate';

describe('interpolate (the I18nModule formatter)', () => {
  it('substitutes {{arg}} — the syntax every dictionary uses', () => {
    expect(interpolate('API Key #{{id}} 不存在', { id: 7 })).toBe(
      'API Key #7 不存在',
    );
    expect(interpolate('表 {{name}} 不属于该数据源', { name: 'ghost' })).toBe(
      '表 ghost 不属于该数据源',
    );
    expect(interpolate('{{a}}-{{ b }}', { a: 1, b: 2 })).toBe('1-2');
  });

  it('does NOT read {{ as an escaped brace (the string-format default did)', () => {
    expect(interpolate('API Key #{{id}} 不存在', { id: 7 })).not.toContain(
      '{id}',
    );
  });

  it('substitutes a single-brace {key} only for a known key', () => {
    expect(
      interpolate('{__i18n_transform_0} 条', { __i18n_transform_0: 3 }),
    ).toBe('3 条');
    expect(interpolate('{"need_clarify":true} {unknown} {x.y}', { x: 1 })).toBe(
      '{"need_clarify":true} {unknown} {x.y}',
    );
  });

  it('leaves a placeholder without a matching arg untouched', () => {
    expect(interpolate('{{count}} 条（唯一率 {{ratio}}）', { count: 4 })).toBe(
      '4 条（唯一率 {{ratio}}）',
    );
  });

  it('stringifies numbers, booleans and nullish values and merges several objects', () => {
    expect(
      interpolate(
        '{{n}} {{b}} {{z}} {{p}}',
        { n: 0, b: false, z: null },
        { p: 2 },
      ),
    ).toBe('0 false null 2');
  });

  it('maps array args to positional {0} / {1}', () => {
    expect(interpolate('{0} of {1}', ['a', 'b'])).toBe('a of b');
  });
});
