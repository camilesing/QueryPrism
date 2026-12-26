// validation-messages — class-validator's DEFAULT constraint texts → i18n
// (I18N-03): a zh user was told "account should not be empty". The global
// I18nValidationPipe only translates messages that ARE i18n keys; the
// library's own English texts went through untouched. This maps a constraint
// to `validation.<rule>` with {property, detail} when its message is that
// default text (matched on the text the library emits, `$property` already
// substituted); a DTO's own message — neither a dotted key nor a default — is
// kept as written. Known limitation: a library upgrade that rewords a default
// falls back to the English text until the pattern here is updated.
import { tr } from './translate';

/** rule → a pattern the library's default message for it matches. */
const DEFAULTS: Record<string, RegExp> = {
  isNotEmpty: /should not be empty$/,
  arrayNotEmpty: /should not be empty$/,
  isString: /must be a string$/,
  // class-validator >=0.14 words this "...an integer number" (and, with
  // each, "each value in <property> must be an integer number") — the
  // shorter form is kept for older releases (I18N-03b: the zh user read the
  // English text on POST /system/assistant {} and /system/workspace/uws).
  isInt: /must be an integer( number)?$/,
  isNumber: /must be a number/,
  isBoolean: /must be a boolean/,
  isArray: /must be an array$/,
  isObject: /must be an object$/,
  isIn: /must be one of the following values/,
  isEnum: /must be one of the following values/,
  isEmail: /must be an email/,
  minLength: /must be longer than or equal to/,
  maxLength: /must be shorter than or equal to/,
  length: /must be longer than or equal to/,
  min: /must not be less than/,
  max: /must not be greater than/,
  matches: /must match .* regular expression/,
  arrayMinSize: /must contain at least/,
  arrayMaxSize: /must contain no more than/,
  nestedValidation: /must be either nested object or class/,
  whitelistValidation: /should not exist$/,
};

/** `<file>.<path>` — what an i18n key looks like here. */
const KEY_RE = /^[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)+$/;

/** The rule's constraint values, read off the default text: the list after
 *  the colon (`isIn`), the bound (`min`, `maxLength`…), both bounds (`length`). */
function detailOf(rule: string, message: string): string {
  if (rule === 'isIn' || rule === 'isEnum') {
    return message.split(': ').slice(1).join(': ');
  }
  const numbers = message.match(/-?\d+(\.\d+)?/g) ?? [];
  return rule === 'length'
    ? numbers.join('–')
    : (numbers[numbers.length - 1] ?? '');
}

/** The message the caller reads for one violated constraint. */
export function localizeConstraint(
  rule: string,
  message: string,
  property: string,
): string {
  if (KEY_RE.test(message)) return tr(message); // the DTO named a key
  const pattern = DEFAULTS[rule];
  if (!pattern || !pattern.test(message)) return message; // the DTO's own text
  const key = `validation.${rule}`;
  const text = tr(key, { property, detail: detailOf(rule, message) });
  return text === key ? message : text; // no such key → the library text
}
