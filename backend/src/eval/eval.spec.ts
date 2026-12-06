// eval.spec — pins the runner/diff machinery itself: stable stringify is
// key-order-insensitive, runAllSuites flattens suites in declaration order,
// and diffBaseline reports changed/missing/added without false positives.
import {
  diffBaseline,
  isRegression,
  runAllSuites,
  stableStringify,
  type EvalCaseResult,
  type EvalDiff,
  type EvalSuite,
} from './eval-runner';
import { EVAL_SUITES } from './eval-suites';
import { loadAnswerSuite, loadGateSuite } from './file-cases';

describe('stableStringify', () => {
  it('is insensitive to object key order', () => {
    expect(stableStringify({ a: 1, b: [2, { y: 1, x: 2 }] })).toBe(
      stableStringify({ b: [2, { x: 2, y: 1 }], a: 1 }),
    );
  });

  it('keeps array order significant', () => {
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]));
  });
});

describe('runAllSuites', () => {
  it('flattens the registry in declaration order', () => {
    const suites: EvalSuite[] = [
      {
        name: 's1',
        cases: [
          { name: 'c1', run: () => 1 },
          { name: 'c2', run: () => 'x' },
        ],
      },
      { name: 's2', cases: [{ name: 'c3', run: () => null }] },
    ];
    const keys = runAllSuites(suites).map((r) => `${r.suite}::${r.case}`);
    expect(keys).toEqual(['s1::c1', 's1::c2', 's2::c3']);
  });

  it('the real registry runs every case and yields JSON-able outputs', () => {
    const results = runAllSuites(EVAL_SUITES);
    expect(results.length).toBeGreaterThanOrEqual(10);
    for (const r of results) {
      expect(() => stableStringify(r.output)).not.toThrow();
    }
  });
});

describe('diffBaseline', () => {
  const base: EvalCaseResult[] = [
    { suite: 's', case: 'same', output: { a: 1 } },
    { suite: 's', case: 'changed', output: [1, 2] },
    { suite: 's', case: 'removed', output: true },
  ];

  it('reports nothing when current matches the baseline', () => {
    const current: EvalCaseResult[] = [
      { suite: 's', case: 'same', output: { a: 1 } },
      { suite: 's', case: 'changed', output: [1, 2] },
      { suite: 's', case: 'removed', output: true },
    ];
    expect(diffBaseline(base, current)).toEqual([]);
  });

  it('flags a changed output with both sides', () => {
    const current: EvalCaseResult[] = [
      { suite: 's', case: 'same', output: { a: 1 } },
      { suite: 's', case: 'changed', output: [1, 3] },
      { suite: 's', case: 'removed', output: true },
    ];
    const diffs = diffBaseline(base, current);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({
      suite: 's',
      case: 'changed',
      kind: 'changed',
      baseline: [1, 2],
      current: [1, 3],
    });
  });

  it('treats key-reordered objects as equal (no false drift)', () => {
    const current: EvalCaseResult[] = [
      { suite: 's', case: 'same', output: { a: 1 } },
      { suite: 's', case: 'changed', output: [1, 2] },
      { suite: 's', case: 'reordered', output: { y: 2, x: 1 } },
      { suite: 's', case: 'removed', output: true },
    ];
    const withReordered = [
      ...base,
      { suite: 's', case: 'reordered', output: { x: 1, y: 2 } },
    ];
    expect(diffBaseline(withReordered, current)).toEqual([]);
  });

  it('flags baseline-only cases as missing and new cases as added', () => {
    const current: EvalCaseResult[] = [
      { suite: 's', case: 'same', output: { a: 1 } },
      { suite: 's', case: 'changed', output: [1, 2] },
      { suite: 's', case: 'brand-new', output: 'hello' },
    ];
    const diffs = diffBaseline(base, current);
    expect(diffs).toContainEqual({
      suite: 's',
      case: 'removed',
      kind: 'missing',
      baseline: true,
    });
    expect(diffs).toContainEqual({
      suite: 's',
      case: 'brand-new',
      kind: 'added',
      current: 'hello',
    });
    expect(diffs).toHaveLength(2);
  });
});

describe('isRegression', () => {
  const diff = (
    kind: EvalDiff['kind'],
    baseline?: unknown,
    current?: unknown,
  ): EvalDiff => ({ suite: 's', case: 'c', kind, baseline, current });

  it('counts only pass → fail for cases that state an expectation', () => {
    expect(isRegression(diff('changed', { pass: true }, { pass: false }))).toBe(
      true,
    );
    // A recovery and a same-verdict detail change are drift, not regressions.
    expect(isRegression(diff('changed', { pass: false }, { pass: true }))).toBe(
      false,
    );
    expect(
      isRegression(
        diff('changed', { pass: false, gate: 'a' }, { pass: false, gate: 'b' }),
      ),
    ).toBe(false);
  });

  it('keeps every other diff blocking', () => {
    // Plain pinned outputs carry no verdict: any change is a regression.
    expect(isRegression(diff('changed', [1, 2], [1, 3]))).toBe(true);
    expect(isRegression(diff('changed', { pass: true }, 'reset'))).toBe(true);
    expect(isRegression(diff('added', undefined, { pass: true }))).toBe(true);
    expect(isRegression(diff('missing', { pass: true }))).toBe(true);
  });
});

describe('data-file cases (backend/eval)', () => {
  it('hold unique ids and expectations that are currently met', () => {
    for (const suite of [loadGateSuite(), loadAnswerSuite()]) {
      expect(suite.cases.length).toBeGreaterThan(0);
      const names = suite.cases.map((c) => c.name);
      expect(new Set(names).size).toBe(names.length);
      for (const c of suite.cases) {
        expect(c.run()).toEqual(expect.objectContaining({ pass: true }));
      }
    }
  });
});
