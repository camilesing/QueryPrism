#!/usr/bin/env node
// run-eval — the `pnpm run eval` CLI. Runs the deterministic suites and
// diffs them against src/eval/baseline.json:
//
//   pnpm run eval           → exit 0 when outputs match, 1 with a diff list
//   pnpm run eval:update    → rewrite baseline.json with the current outputs
//
// Run via ts-node from the backend/ directory; the baseline lives next to
// this file in the SOURCE tree (dist/ has no JSON copies).
import * as fs from 'fs';
import * as path from 'path';
import { diffBaseline, runAllSuites, type EvalCaseResult } from './eval-runner';
import { EVAL_SUITES } from './eval-suites';

const BASELINE_PATH = path.join(__dirname, 'baseline.json');

function readBaseline(): EvalCaseResult[] {
  if (!fs.existsSync(BASELINE_PATH)) return [];
  return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) as EvalCaseResult[];
}

function writeBaseline(results: ReturnType<typeof runAllSuites>): void {
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(results, null, 2)}\n`);
}

const update = process.argv.includes('--update');
const current = runAllSuites(EVAL_SUITES);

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
for (const diff of diffs) {
  const label = `${diff.suite} :: ${diff.case}`;
  if (diff.kind === 'changed') {
    console.log(
      `DRIFT  ${label}\n  baseline: ${JSON.stringify(diff.baseline)}\n  current:  ${JSON.stringify(diff.current)}`,
    );
  } else if (diff.kind === 'missing') {
    console.log(`MISSING  ${label} (case removed or renamed)`);
  } else {
    console.log(
      `ADDED    ${label} (no baseline entry — run eval:update after review)`,
    );
  }
}
console.log(
  `\neval: ${diffs.length} diff(s). If intentional, run \`pnpm run eval:update\`.`,
);
process.exit(1);
