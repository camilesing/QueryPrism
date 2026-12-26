import { requestContextStorage } from '../context/request-context';
import { localizeConstraint } from './validation-messages';

// The test dictionary (en) is wired; zh-CN is swapped in for one case.
describe('localizeConstraint (I18N-03)', () => {
  it('renders a class-validator default text through validation.<rule> with the property', () => {
    expect(
      localizeConstraint(
        'isNotEmpty',
        'account should not be empty',
        'account',
      ),
    ).toBe('account should not be empty');
    expect(
      localizeConstraint('isString', 'name must be a string', 'name'),
    ).toBe('name must be a string');
    expect(localizeConstraint('isInt', 'page must be an integer', 'page')).toBe(
      'page must be an integer',
    );
    // class-validator 0.15's wording, plain and with each: true (I18N-03b)
    expect(
      localizeConstraint('isInt', 'type must be an integer number', 'type'),
    ).toBe('type must be an integer');
    expect(
      localizeConstraint(
        'isInt',
        'each value in uid_list must be an integer number',
        'uid_list',
      ),
    ).toBe('uid_list must be an integer');
  });

  it('carries the constraint values: the list, the bound, both bounds', () => {
    expect(
      localizeConstraint(
        'isIn',
        'kind must be one of the following values: a, b',
        'kind',
      ),
    ).toBe('kind must be one of: a, b');
    expect(
      localizeConstraint(
        'maxLength',
        'name must be shorter than or equal to 64 characters',
        'name',
      ),
    ).toBe('name must be at most 64 characters');
    expect(
      localizeConstraint(
        'length',
        'code must be longer than or equal to 1 and shorter than or equal to 8 characters',
        'code',
      ),
    ).toBe('code must be 1–8 characters long');
    expect(
      localizeConstraint('min', 'size must not be less than 1', 'size'),
    ).toBe('size must not be less than 1');
  });

  it("translates a DTO that named an i18n key, and keeps a DTO's own text", () => {
    expect(
      localizeConstraint('isNotEmpty', 'common.id_is_required', 'id'),
    ).toBe('id is required');
    expect(
      localizeConstraint('matches', 'name must not be blank', 'name'),
    ).toBe('name must not be blank');
  });

  it('reads the rule in zh-CN for a zh user', () => {
    // tr() picks the language from the request context's user
    requestContextStorage.run({ user: { language: 'zh-CN' } }, () => {
      expect(
        localizeConstraint(
          'isNotEmpty',
          'account should not be empty',
          'account',
        ),
      ).toBe('account 不能为空');
      expect(
        localizeConstraint(
          'isIn',
          'kind must be one of the following values: a, b',
          'kind',
        ),
      ).toBe('kind 必须是以下值之一：a, b');
      expect(
        localizeConstraint(
          'isInt',
          'each value in uid_list must be an integer number',
          'uid_list',
        ),
      ).toBe('uid_list 必须是整数');
    });
  });
});
