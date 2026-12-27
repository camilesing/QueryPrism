// dashboard-params spec — the {{param}} substitution contract: reference
// extraction, strict filter validation on save, lenient coercion on read,
// default / preset resolution, and the rendering rules (escaping, enum
// membership for static options, date / number shape, NULL for a missing
// optional value, 400 for a missing required one, range vs scalar suffixes).
import { BadRequestException } from '@nestjs/common';
import {
  DATE_PRESETS,
  coerceFilters,
  extractParamRefs,
  normalizeFilters,
  resolveDatePreset,
  resolveParamValues,
  substituteParams,
  type DashboardFilter,
} from './dashboard-params';

const enumFilter = (over: Partial<DashboardFilter> = {}): DashboardFilter => ({
  name: 'region',
  label: '区域',
  type: 'enum',
  options: [
    { label: '华东', value: 'east' },
    { label: '华北', value: 'north' },
  ],
  ...over,
});

const dateFilter = (over: Partial<DashboardFilter> = {}): DashboardFilter => ({
  name: 'd',
  label: '日期',
  type: 'date_range',
  ...over,
});

const numFilter = (over: Partial<DashboardFilter> = {}): DashboardFilter => ({
  name: 'n',
  label: '金额',
  type: 'number_range',
  ...over,
});

/** The message is translated (en in tests): assert a fragment of its text. */
const expect400 = (fn: () => unknown, text: string) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    expect((e as BadRequestException).message).toContain(text);
    return;
  }
  throw new Error('expected a BadRequestException containing ' + text);
};

describe('extractParamRefs', () => {
  it('lists every reference, deduplicated, keeping the range suffix', () => {
    expect(
      extractParamRefs(
        "SELECT 1 FROM t WHERE a = '{{x}}' AND b BETWEEN '{{ d.start }}' AND '{{d.end}}' AND c = '{{x}}'",
      ),
    ).toEqual(['x', 'd.start', 'd.end']);
  });

  it('ignores braces that are not parameter references', () => {
    expect(extractParamRefs("SELECT '{{}}', '{{1abc}}', '{x}'")).toEqual([]);
  });
});

describe('normalizeFilters', () => {
  it('accepts a valid list and trims it to the known keys', () => {
    const out = normalizeFilters([
      { ...enumFilter(), junk: 'x', id: 'f1' },
      { ...dateFilter(), default: 'last_7_days', required: true },
      { ...numFilter(), default: [0, 100] },
      { name: 'kw', label: '关键词', type: 'text', default: '' },
    ]);
    expect(out).toEqual([
      {
        id: 'f1',
        name: 'region',
        label: '区域',
        type: 'enum',
        options: enumFilter().options,
      },
      {
        name: 'd',
        label: '日期',
        type: 'date_range',
        required: true,
        default: 'last_7_days',
      },
      { name: 'n', label: '金额', type: 'number_range', default: [0, 100] },
      { name: 'kw', label: '关键词', type: 'text' },
    ]);
  });

  it('keeps a dynamic enum with its datasource + SQL and a static one without', () => {
    const out = normalizeFilters([
      enumFilter({
        optionSql: { datasource: 3, sql: 'SELECT DISTINCT region FROM o' },
      }),
    ]);
    expect(out[0].optionSql).toEqual({
      datasource: 3,
      sql: 'SELECT DISTINCT region FROM o',
    });
    expect(out[0].options).toBeUndefined();
  });

  it('refuses what a viewer could not use', () => {
    expect400(() => normalizeFilters({}), 'must be an array');
    expect400(() => normalizeFilters(['x']), 'Invalid filter definition');
    expect400(
      () => normalizeFilters([enumFilter({ name: '1bad' })]),
      'Filter name',
    );
    expect400(
      () => normalizeFilters([enumFilter(), enumFilter({ label: 'Other' })]),
      'Duplicate',
    );
    expect400(
      () => normalizeFilters([enumFilter({ type: 'magic' as never })]),
      'Unsupported filter type',
    );
    expect400(
      () => normalizeFilters([enumFilter({ label: ' ' })]),
      'display label',
    );
    expect400(
      () => normalizeFilters([enumFilter({ options: [] })]),
      'static option list',
    );
    expect400(
      () =>
        normalizeFilters([
          enumFilter({
            options: undefined,
            optionSql: { datasource: 1 } as never,
          }),
        ]),
      'both a datasource',
    );
    expect400(
      () =>
        normalizeFilters([enumFilter({ options: [{ label: 'x' }] as never })]),
      'without a value',
    );
    expect400(
      () => normalizeFilters([enumFilter({ default: 'west' })]),
      'not one of its options: west',
    );
    expect400(
      () =>
        normalizeFilters([
          enumFilter({
            name: 'tags',
            multiple: true,
            default: ['east', 'west'],
          }),
        ]),
      'not one of its options: west',
    );
  });

  it('keeps a default inside the static list, and any default of a dynamic enum', () => {
    expect(
      normalizeFilters([enumFilter({ default: 'north' })])[0].default,
    ).toBe('north');
    expect(
      normalizeFilters([
        enumFilter({
          name: 'tags',
          multiple: true,
          default: ['east', 'north'],
        }),
      ])[0].default,
    ).toEqual(['east', 'north']);
    // no static list to check against — escaping + the read-only validator
    expect(
      normalizeFilters([
        enumFilter({
          options: undefined,
          optionSql: { datasource: 1, sql: 'SELECT id FROM t' },
          default: 'anything',
        }),
      ])[0].default,
    ).toBe('anything');
  });

  it('null / empty means no filters', () => {
    expect(normalizeFilters(null)).toEqual([]);
    expect(normalizeFilters('')).toEqual([]);
  });
});

describe('coerceFilters', () => {
  it('drops unusable entries instead of failing the load', () => {
    expect(
      coerceFilters([
        enumFilter(),
        { name: 'bad name', label: 'x', type: 'text' },
        { name: 'ok', label: 'x', type: 'unknown' },
        'junk',
      ]),
    ).toEqual([enumFilter()]);
    expect(coerceFilters(null)).toEqual([]);
  });
});

describe('resolveDatePreset', () => {
  it('resolves every preset to an inclusive local [start, end] ending today', () => {
    const now = new Date(2026, 11, 26); // Saturday 2026-12-26
    expect(resolveDatePreset('today', now)).toEqual([
      '2026-12-26',
      '2026-12-26',
    ]);
    expect(resolveDatePreset('yesterday', now)).toEqual([
      '2026-12-25',
      '2026-12-25',
    ]);
    expect(resolveDatePreset('last_7_days', now)).toEqual([
      '2026-12-20',
      '2026-12-26',
    ]);
    expect(resolveDatePreset('last_30_days', now)).toEqual([
      '2026-11-27',
      '2026-12-26',
    ]);
    expect(resolveDatePreset('this_week', now)).toEqual([
      '2026-12-21',
      '2026-12-26',
    ]);
    expect(resolveDatePreset('this_month', now)).toEqual([
      '2026-12-01',
      '2026-12-26',
    ]);
    expect(resolveDatePreset('this_year', now)).toEqual([
      '2026-01-01',
      '2026-12-26',
    ]);
    for (const p of DATE_PRESETS) {
      const [s, e] = resolveDatePreset(p, now);
      expect(s <= e).toBe(true);
    }
  });

  it('pads single-digit months and days', () => {
    const now = new Date(2026, 0, 3);
    expect(resolveDatePreset('last_7_days', now)).toEqual([
      '2025-12-28',
      '2026-01-03',
    ]);
  });
});

describe('resolveParamValues', () => {
  it('prefers the caller value, else the default, else a preset, else nothing', () => {
    const filters = [
      enumFilter({ default: 'north' }),
      dateFilter({ default: 'last_7_days' }),
      dateFilter({ name: 'd2', default: ['2026-01-01', '2026-01-31'] }),
      numFilter(),
      enumFilter({ name: 'tags', multiple: true, default: 'east' }),
    ];
    const now = new Date(2026, 11, 26);
    expect(
      resolveParamValues(filters, { region: 'east', n: [1, 2] }, now),
    ).toEqual({
      region: 'east',
      d: ['2026-12-20', '2026-12-26'],
      d2: ['2026-01-01', '2026-01-31'],
      n: [1, 2],
      tags: ['east'],
    });
  });

  it('reads a null / non-object values object as empty, not a crash', () => {
    // load_resource forwards its body's `params` unvalidated: JSON null
    expect(
      resolveParamValues([enumFilter({ default: 'north' })], null),
    ).toEqual({
      region: 'north',
    });
    expect(resolveParamValues([enumFilter()], 'oops')).toEqual({});
  });

  it('treats an empty list / blank as "no value" so the default applies', () => {
    expect(
      resolveParamValues([enumFilter({ default: 'north' })], { region: '' }),
    ).toEqual({
      region: 'north',
    });
    expect(
      resolveParamValues(
        [enumFilter({ name: 't', multiple: true, default: ['east'] })],
        { t: [] },
      ),
    ).toEqual({ t: ['east'] });
  });

  it('rejects a range shape with a side missing instead of falling back (DASHF-21)', () => {
    const filters = [dateFilter(), numFilter()];
    const sql =
      'SELECT 1 WHERE d BETWEEN {{d.start}} AND {{d.end}} AND n BETWEEN {{n.min}} AND {{n.max}}';
    // number range: one element, one side of the object, an explicit null
    expect(() => substituteParams(sql, filters, { n: [10] })).toThrow(
      /two numbers/i,
    );
    expect(() => substituteParams(sql, filters, { n: { min: 1 } })).toThrow(
      /two numbers/i,
    );
    expect(() => substituteParams(sql, filters, { n: [10, null] })).toThrow(
      /two numbers/i,
    );
    // date range: the same shapes are a 400 too now, not NULL
    expect(() => substituteParams(sql, filters, { d: ['2026-12-01'] })).toThrow(
      /YYYY-MM-DD/,
    );
    expect(() =>
      substituteParams(sql, filters, { d: ['2026-12-01', null] }),
    ).toThrow(/YYYY-MM-DD/);
    // a scalar stays "treated as missing": the default (or NULL) applies
    expect(substituteParams(sql, filters, { n: 'oops', d: 'oops' })).toBe(
      'SELECT 1 WHERE d BETWEEN NULL AND NULL AND n BETWEEN NULL AND NULL',
    );
  });

  it('accepts {start, end} objects for ranges', () => {
    expect(
      resolveParamValues([dateFilter()], {
        d: { start: '2026-02-01', end: '2026-02-28' },
      }),
    ).toEqual({ d: ['2026-02-01', '2026-02-28'] });
  });
});

describe('substituteParams', () => {
  it('renders string-like values quoted with single quotes doubled', () => {
    const filters = [
      enumFilter(),
      { name: 'kw', label: 'k', type: 'text' } as DashboardFilter,
    ];
    expect(
      substituteParams(
        'SELECT * FROM t WHERE region = {{region}} AND name LIKE {{kw}}',
        filters,
        { region: 'east', kw: "%O'Neil%" },
      ),
    ).toBe("SELECT * FROM t WHERE region = 'east' AND name LIKE '%O''Neil%'");
  });

  it('renders a multi-select enum as a quoted list and an empty one as NULL', () => {
    const filters = [enumFilter({ multiple: true })];
    expect(
      substituteParams(
        'SELECT * FROM t WHERE region IN ({{region}})',
        filters,
        {
          region: ['east', 'north'],
        },
      ),
    ).toBe("SELECT * FROM t WHERE region IN ('east', 'north')");
    const dynamic = enumFilter({
      multiple: true,
      options: undefined,
      optionSql: { datasource: 1, sql: 'SELECT 1' },
    });
    expect(
      substituteParams(
        'SELECT * FROM t WHERE region IN ({{region}})',
        [dynamic],
        {
          region: ["e'ast", 'north'],
        },
      ),
    ).toBe("SELECT * FROM t WHERE region IN ('e''ast', 'north')");
    expect(
      substituteParams(
        'SELECT * FROM t WHERE region IN ({{region}})',
        filters,
        { region: [] },
      ),
    ).toBe('SELECT * FROM t WHERE region IN (NULL)');
  });

  it('refuses an enum value outside a static option list', () => {
    expect400(
      () =>
        substituteParams(
          'SELECT * FROM t WHERE a = {{region}}',
          [enumFilter()],
          { region: 'west' },
        ),
      'not one of its options',
    );
  });

  it('does not membership-check a dynamic enum (escaping + the read-only validator cover it)', () => {
    const dyn = enumFilter({
      optionSql: { datasource: 1, sql: 'SELECT 1' },
      options: undefined,
    });
    expect(
      substituteParams('SELECT * FROM t WHERE a = {{region}}', [dyn], {
        region: "x' OR '1'='1",
      }),
    ).toBe("SELECT * FROM t WHERE a = 'x'' OR ''1''=''1'");
  });

  it('renders each side of a date range and validates both dates', () => {
    const sql = 'SELECT * FROM t WHERE d BETWEEN {{d.start}} AND {{d.end}}';
    expect(
      substituteParams(sql, [dateFilter()], {
        d: ['2026-01-01', '2026-01-31'],
      }),
    ).toBe("SELECT * FROM t WHERE d BETWEEN '2026-01-01' AND '2026-01-31'");
    expect400(
      () =>
        substituteParams(sql, [dateFilter()], {
          d: ['2026-01-01', '2026/01/31'],
        }),
      'YYYY-MM-DD',
    );
    expect400(
      () => substituteParams('SELECT {{d}}', [dateFilter()], { d: ['a', 'b'] }),
      'is a range',
    );
    expect400(
      () => substituteParams('SELECT {{d.min}}', [dateFilter()], {}),
      'is a range',
    );
  });

  it('renders numbers unquoted and refuses a non-number', () => {
    const sql = 'SELECT * FROM t WHERE amount BETWEEN {{n.min}} AND {{n.max}}';
    expect(substituteParams(sql, [numFilter()], { n: ['10', 20.5] })).toBe(
      'SELECT * FROM t WHERE amount BETWEEN 10 AND 20.5',
    );
    expect400(
      () => substituteParams(sql, [numFilter()], { n: [1, 'abc'] }),
      'two numbers',
    );
    expect400(
      () => substituteParams(sql, [numFilter()], { n: [1, '1; DROP TABLE t'] }),
      'two numbers',
    );
  });

  it('NULLs a missing optional value and refuses a missing required one', () => {
    expect(
      substituteParams(
        'SELECT {{region}}, {{n.min}}',
        [enumFilter(), numFilter()],
        {},
      ),
    ).toBe('SELECT NULL, NULL');
    expect400(
      () =>
        substituteParams(
          'SELECT {{region}}',
          [enumFilter({ required: true })],
          {},
        ),
      'has no value',
    );
  });

  it('refuses a scalar with a range suffix, and an unknown name', () => {
    expect400(
      () => substituteParams('SELECT {{region.start}}', [enumFilter()], {}),
      'not a range',
    );
    expect400(
      () => substituteParams('SELECT {{nope}}', [enumFilter()], {}),
      'undefined parameter',
    );
  });

  it('applies defaults and presets when no value is sent', () => {
    const now = new Date(2026, 11, 26);
    expect(
      substituteParams(
        'SELECT * FROM t WHERE d BETWEEN {{d.start}} AND {{d.end}} AND region = {{region}}',
        [
          dateFilter({ default: 'this_month' }),
          enumFilter({ default: 'north' }),
        ],
        {},
        now,
      ),
    ).toBe(
      "SELECT * FROM t WHERE d BETWEEN '2026-12-01' AND '2026-12-26' AND region = 'north'",
    );
  });

  it('returns SQL without references untouched', () => {
    expect(substituteParams('SELECT 1', [], {})).toBe('SELECT 1');
  });
});
