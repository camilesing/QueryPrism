// Placeholder interpolation for nestjs-i18n — the `formatter` of
// I18nModule.forRoot (app.module.ts) and of the test stub (test-i18n.ts).
//
// Why this file exists: nestjs-i18n's module-level default formatter is
// `string-format`, whose placeholder syntax is `{name}` and which reads `{{`
// as an ESCAPED `{`. Every dictionary entry in src/i18n uses the nestjs-i18n
// syntax `{{arg}}`, so with the default formatter a message like
// "API Key #{{id}} 不存在" came out as the literal "API Key #{id} 不存在" —
// never substituted, in every language. (The hand-written test stub used to
// interpolate on its own, so unit specs stayed green while the runtime showed
// raw placeholders — both now share this function.)
//
// Rules: `{{ key }}` (whitespace tolerated) and `{key}` are replaced when
// `key` names a forwarded arg; an unknown placeholder is left untouched. The
// single-brace form is accepted for a KNOWN key only — nestjs-i18n hands
// `{__i18n_transform_N}` placeholders to the formatter after applying
// `{{ x | pipe }}` transforms, and no dictionary carries a literal `{word}`
// (checked when this was written), so a known-key match cannot clobber prose.
// Wider than nestjs-i18n's `Formatter` on purpose (args may carry non-string
// values, e.g. a number or a boolean): a function taking `Record<string, unknown>`
// is assignable where `Formatter` expects `Record<string, string>`.
export type InterpolateFn = (
  template: string,
  ...args: Array<string | Record<string, unknown> | unknown[]>
) => string;

type Arg = Parameters<InterpolateFn>[number];

/** Named args from every object, positional `{0}` / `{1}` from arrays. */
function valuesOf(args: readonly Arg[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const arg of args) {
    if (typeof arg === 'string') continue;
    if (Array.isArray(arg)) {
      arg.forEach((value, index) => {
        values[String(index)] = value;
      });
    } else if (arg) {
      Object.assign(values, arg);
    }
  }
  return values;
}

export const interpolate: InterpolateFn = (template, ...args) => {
  const values = valuesOf(args);
  return template.replace(
    /\{\{\s*([\w$]+)\s*\}\}|\{\s*([\w$]+)\s*\}/g,
    (match: string, braced: string | undefined, single: string | undefined) => {
      const key = braced ?? single ?? '';
      return Object.prototype.hasOwnProperty.call(values, key)
        ? String(values[key])
        : match;
    },
  );
};
