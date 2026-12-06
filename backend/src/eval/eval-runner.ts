// eval-runner — runs the deterministic eval suites and diffs their outputs
// against the recorded baseline JSON.
//
// The suites exercise PURE functions only (table recall ranking, SQL feedback
// rendering, analysis number checks, column-permission verification, keyword
// alias expansion): no LLM call, no database, no clock — the same input always
// produces the same output. A diff therefore means real behavior drift, and
// `pnpm run eval` fails CI on it; `pnpm run eval:update` re-records the
// baseline after an intentional change.
//
// Known limitations: the baseline pins OUTPUTS, not semantics — a refactor
// that changes output shape forces a baseline rewrite even when behavior is
// equivalent; suites must stay deterministic (no Date.now(), no randomness,
// no I/O inside `run`).
export interface EvalCase {
  /** Stable case id (part of the baseline key — never rename casually). */
  name: string;
  /** Deterministic zero-arg computation returning a JSON-able value. */
  run: () => unknown;
}

export interface EvalSuite {
  name: string;
  cases: EvalCase[];
}

/** One flattened suite/case result — the unit the baseline records. */
export interface EvalCaseResult {
  suite: string;
  case: string;
  output: unknown;
}

/** One baseline mismatch. */
export interface EvalDiff {
  suite: string;
  case: string;
  kind: 'changed' | 'missing' | 'added';
  baseline?: unknown;
  current?: unknown;
}

/** JSON.stringify with object keys sorted — order-insensitive deep equality. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = sortValue((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** Flatten and run every suite. Case order is suite-declaration order. */
export function runAllSuites(suites: readonly EvalSuite[]): EvalCaseResult[] {
  const results: EvalCaseResult[] = [];
  for (const suite of suites) {
    for (const testCase of suite.cases) {
      results.push({
        suite: suite.name,
        case: testCase.name,
        output: testCase.run(),
      });
    }
  }
  return results;
}

/** Diff current results against the baseline. Missing = in baseline only
 *  (the case was removed or renamed), added = new case with no baseline. */
export function diffBaseline(
  baseline: readonly EvalCaseResult[],
  current: readonly EvalCaseResult[],
): EvalDiff[] {
  const diffs: EvalDiff[] = [];
  const keyOf = (r: EvalCaseResult) => `${r.suite}::${r.case}`;
  const baseByKey = new Map(baseline.map((r) => [keyOf(r), r]));
  const seen = new Set<string>();
  for (const result of current) {
    const key = keyOf(result);
    seen.add(key);
    const base = baseByKey.get(key);
    if (!base) {
      diffs.push({
        suite: result.suite,
        case: result.case,
        kind: 'added',
        current: result.output,
      });
    } else if (
      stableStringify(base.output) !== stableStringify(result.output)
    ) {
      diffs.push({
        suite: result.suite,
        case: result.case,
        kind: 'changed',
        baseline: base.output,
        current: result.output,
      });
    }
  }
  for (const result of baseline) {
    if (!seen.has(keyOf(result))) {
      diffs.push({
        suite: result.suite,
        case: result.case,
        kind: 'missing',
        baseline: result.output,
      });
    }
  }
  return diffs;
}

/** The verdict of a case that states its own expectation (`{ pass, … }`);
 *  null for plain pinned outputs. */
function passFailOf(value: unknown): boolean | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const pass = (value as { pass?: unknown }).pass;
  return typeof pass === 'boolean' ? pass : null;
}

/** Whether a diff is a REGRESSION. For pass/fail cases only pass → fail
 *  counts: a fail → pass recovery or a detail change at the same verdict is
 *  reported but non-blocking. Any other diff — a plain pinned output that
 *  changed, an added case without a baseline entry, a missing case — stays a
 *  regression until the baseline is re-recorded with the explicit command. */
export function isRegression(diff: EvalDiff): boolean {
  if (diff.kind !== 'changed') return true;
  const before = passFailOf(diff.baseline);
  const after = passFailOf(diff.current);
  if (before === null || after === null) return true;
  return before === true && after === false;
}
