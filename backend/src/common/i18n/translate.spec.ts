import { requestContextStorage } from '../context/request-context';
import { setI18n, tr } from './translate';
import { createTestI18n } from './test-i18n';

describe('tr()', () => {
  beforeEach(() => setI18n(createTestI18n()));

  it('translates with the request language and interpolates args', () => {
    requestContextStorage.run(
      { user: { id: 1, account: 'a', oid: 1, language: 'zh-CN' } },
      () => {
        expect(tr('auth.token_expired')).toBe('登录已过期，请重新登录');
      },
    );
    requestContextStorage.run({}, () => {
      expect(tr('common.internal_error')).toBe('Internal server error');
    });
  });

  it('interpolates {{arg}} placeholders with the forwarded args', () => {
    setI18n(createTestI18n());
    requestContextStorage.run({}, () => {
      expect(tr('apikey.not_found', { id: 7 })).toBe('API Key #7 not found');
      expect(tr('semantic.table_not_in_datasource', { name: 'ghost' })).toBe(
        'Table ghost is not part of this datasource',
      );
    });
    requestContextStorage.run(
      { user: { id: 1, account: 'a', oid: 1, language: 'zh-CN' } },
      () => {
        expect(tr('semantic.table_not_in_datasource', { name: 'orders' })).toBe(
          '表 orders 不属于该数据源',
        );
      },
    );
  });

  it('returns the key when no i18n service is wired', () => {
    setI18n(null);
    expect(tr('auth.not_logged_in')).toBe('auth.not_logged_in');
  });
});
