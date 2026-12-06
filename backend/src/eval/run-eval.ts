#!/usr/bin/env node
// run-eval — the `pnpm run eval` CLI. Runs the deterministic suites and diffs
// them against src/eval/baseline.json:
//
//   pnpm run eval           → exit 0 when nothing regressed, 1 with the list
//   pnpm run eval:update    → rewrite baseline.json with the current outputs
//
// Two layers run together: the pure-function suites (eval-suites.ts, outputs
// pinned as-is) and the data-file cases under backend/eval/ (file-cases.ts,
// each case states its expectation and emits `{ pass, … }`). A REGRESSION is a
// plain output that changed, an added/missing case, or a pass → fail flip;
// a fail → pass recovery or a same-verdict detail change is only reported.
//
// Run via ts-node from the backend/ directory; the baseline lives next to
// this file in the SOURCE tree (dist/ has no JSON copies).
import * as fs from 'fs';
import * as path from 'path';
import {
  diffBaseline,
  isRegression,
  runAllSuites,
  type EvalCaseResult,
} from './eval-runner';
import { EVAL_SUITES } from './eval-suites';
import { loadAnswerSuite, loadGateSuite } from './file-cases';

const BASELINE_PATH = path.join(__dirname, 'baseline.json');

function readBaseline(): EvalCaseResult[] {
  if (!fs.existsSync(BASELINE_PATH)) return [];
  return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as EvalCaseResult[];
}

function writeBaseline(results: ReturnType<typeof runAllSuites>): void {
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(results, null, 2)}\n`);
}

const update = process.argv.includes('--update');
const current = runAllSuites([
  ...EVAL_SUITES,
  loadGateSuite(),
  loadAnswerSuite(),
]);

if (update) {
  writeBaseline(current);
  console.log(`eval: recorded ${current.length} case outputs -> baseline.json`);
  process.exit(0);
}

const diffs = diffBaseline(readBaseline(), current);
console.log(`eval: ran ${current.length} cases against the baseline`);
if (diffs.length === 0) {
  console.log('eval: no drift');
  process.exit(0);
}
const regressions = diffs.filter(isRegression).length;
for (const diff of diffs) {
  const label = `${diff.suite} :: ${diff.case}`;
  const tag = isRegression(diff) ? 'REGRESSION' : 'drift     ';
  if (diff.kind === 'changed') {
    console.log(
      `${tag}  ${label}\n  baseline: ${JSON.stringify(diff.baseline)}\n  current:  ${JSON.stringify(diff.current)}`,
    );
  } else if (diff.kind === 'missing') {
    console.log(`REGRESSION  ${label} (case removed or renamed)`);
  } else {
    console.log(
      `REGRESSION  ${label} (no baseline entry — run eval:update after review)`,
    );
  }
}
console.log(
  `\neval: ${regressions} regression(s), ${diffs.length - regressions} non-blocking drift(s). If intentional, run \`pnpm run eval:update\`.`,
);
process.exit(regressions > 0 ? 1 : 0);
