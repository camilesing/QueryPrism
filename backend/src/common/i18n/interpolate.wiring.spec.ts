// The REAL nestjs-i18n path (module, JSON loader, I18nService — not the
// hand-written stub in test-i18n.ts) with the formatter app.module.ts
// registers. Before `formatter: interpolate` the module fell back to
// string-format, whose `{{` is an escaped `{`: every `{{arg}}` in
// src/i18n reached the API as the literal `{arg}`. The stub interpolated on
// its own, so no spec noticed — this one boots the module.
import { join } from 'node:path';
import { Test, TestingModule } from '@nestjs/testing';
import { I18nModule, I18nService } from 'nestjs-i18n';
import { interpolate } from './interpolate';

describe('I18nModule with the interpolate formatter (real nestjs-i18n)', () => {
  let i18n: I18nService;
  let moduleRef: TestingModule;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: 'en',
          // Same options as app.module.ts (no `watch`, no request resolvers).
          formatter: interpolate,
          loaderOptions: { path: join(__dirname, '..', '..', 'i18n') },
        }),
      ],
    }).compile();
    await moduleRef.init();
    i18n = moduleRef.get(I18nService);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('substitutes {{arg}} in both languages', () => {
    expect(i18n.t('apikey.not_found', { lang: 'zh-CN', args: { id: 7 } })).toBe(
      'API Key #7 不存在',
    );
    expect(i18n.t('apikey.not_found', { lang: 'en', args: { id: 7 } })).toBe(
      'API Key #7 not found',
    );
    expect(
      i18n.t('semantic.table_not_in_datasource', {
        lang: 'en',
        args: { name: 'ghost' },
      }),
    ).toBe('Table ghost is not part of this datasource');
  });

  it('renders the suggestion reasons the /set/semantic panel shows', () => {
    expect(
      i18n.t('semantic.suggest_reason.categorical_text', {
        lang: 'zh-CN',
        args: { count: 4, ratio: '80%' },
      }),
    ).toBe('采样中只有 4 个去重值（唯一率 80%）');
    expect(
      i18n.t('semantic.suggest_reason.numeric_additive', {
        lang: 'zh-CN',
        args: { ratio: '90%', aggregation: 'SUM' },
      }),
    ).toBe('90% 为数值、非负且存在重复值——SUM 看起来可累加');
  });

  it('is the registered formatter, not the string-format default', () => {
    // string-format reads `{{` as an escaped `{` and would answer "{id}".
    expect(
      i18n.t('apikey.not_found', { lang: 'en', args: { id: 1 } }),
    ).not.toContain('{id}');
  });
});
