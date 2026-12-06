// file-cases — the data-file eval suites under backend/eval/. Unlike
// eval-suites.ts (pure-function outputs pinned as-is), every case here states
// its own expectation, so its output is `{ pass, … }` and eval-runner can
// tell a regression (pass → fail) from a harmless detail change.
// Deterministic: no LLM call, no database, no clock.
//
//   gate-cases.json    question + optional intent + SQL → the FIRST
//                      deterministic gate that rejects it, compared with
//                      `expect_gate` (a registered gate id, or null = accepted)
//   answer-cases.json  analysis text + result rows → whether
//                      flagContradictoryNumbers flags it, compared with `expect`
//
// Known limitations: the gates run in isolation, not inside runCore — no
// row-permission merge, no column permissions, no execution; a case pins the
// DEFAULT intent.* switches, not a deployment's saved parameters.
import * as fs from 'fs';
import * as path from 'path';
import { checkAnswerConsistency } from '../chat/answer-consistency';
import { chatMessages } from '../chat/chat-messages';
import { PIPELINE_GATE_IDS } from '../chat/pipeline-gates';
import { SqlSafetyService } from '../chat/sql-safety.service';
import {
  intentCheckFlags,
  intentCheckMessages,
  verifySqlIntent,
} from '../chat/sql-intent-verify';
import type { SqlGateId } from '../llm/sql-feedback';
import { parseSqlIntent } from '../llm/sql-intent';
import type { EvalSuite } from './eval-runner';

const DATA_DIR = path.join(__dirname, '..', '..', 'eval');

interface GateCaseFile {
  id: string;
  question: string;
  intent?: unknown;
  sql: string;
  dialect: string;
  /** Checked-table list of the datasource the SQL is validated against. */
  tables: string[];
  /** Registered gate id expected to reject the SQL; null = accepted. */
  expect_gate: SqlGateId | null;
}

interface AnswerCaseFile {
  id: string;
  analysis: string;
  rows: unknown[][];
  expect: 'pass' | 'flagged';
  /** The persisted `truncated` flag of the result — a capped result has no
   *  trustworthy column sums, so they stay out of the comparable pool. */
  truncated?: boolean;
}

function readCases<T extends { id: string }>(file: string): T[] {
  const full = path.join(DATA_DIR, file);
  if (!fs.existsSync(full)) {
    throw new Error(`eval data file missing: ${full}`);
  }
  const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as T[];
  const ids = new Set<string>();
  for (const c of parsed) {
    if (typeof c.id !== 'string' || c.id.trim() === '' || ids.has(c.id)) {
      throw new Error(
        `${file}: every case needs a unique non-empty id (got ${String(c.id)})`,
      );
    }
    ids.add(c.id);
  }
  return parsed;
}

// The code defaults of the five intent.* switches: the eval pins default
// behavior, not a deployment's saved parameters.
const FLAGS = intentCheckFlags({
  intentCheckTopN: true,
  intentCheckTimeRange: true,
  intentCheckTimeGrain: true,
  intentCheckComparison: false,
  intentCheckGroupBy: false,
});
const MESSAGES = intentCheckMessages(chatMessages('en'));
const SAFETY = new SqlSafetyService();

/** The first deterministic gate that rejects the SQL, in runCore order. */
export function gateOf(caseFile: GateCaseFile): SqlGateId | null {
  const safety = SAFETY.validate(
    caseFile.sql,
    caseFile.tables,
    caseFile.dialect,
  );
  if (!safety.ok) return safety.gate ?? 'safety_unparsable';
  const violations = verifySqlIntent({
    sql: caseFile.sql,
    intent: parseSqlIntent(caseFile.intent) ?? undefined,
    question: caseFile.question,
    dialect: caseFile.dialect,
    flags: FLAGS,
    messages: MESSAGES,
  });
  return violations.length > 0 ? 'intent_declared' : null;
}

export function loadGateSuite(): EvalSuite {
  const cases = readCases<GateCaseFile>('gate-cases.json');
  const known = PIPELINE_GATE_IDS as readonly string[];
  for (const c of cases) {
    if (c.expect_gate !== null && !known.includes(c.expect_gate)) {
      throw new Error(
        `gate-cases.json ${c.id}: expect_gate ${String(c.expect_gate)} is not a registered gate`,
      );
    }
  }
  return {
    name: 'gate',
    cases: cases.map((c) => ({
      name: c.id,
      run: () => {
        const gate = gateOf(c);
        return { pass: gate === c.expect_gate, gate, expected: c.expect_gate };
      },
    })),
  };
}

export function loadAnswerSuite(): EvalSuite {
  const cases = readCases<AnswerCaseFile>('answer-cases.json');
  for (const c of cases) {
    if (c.expect !== 'pass' && c.expect !== 'flagged') {
      throw new Error(
        `answer-cases.json ${c.id}: expect must be pass or flagged`,
      );
    }
  }
  return {
    name: 'answer',
    cases: cases.map((c) => ({
      name: c.id,
      run: () => {
        const report = checkAnswerConsistency(c.analysis, c.rows, {
          truncated: c.truncated === true,
        });
        return {
          pass: report.flagged === (c.expect === 'flagged'),
          verdict: report.flagged ? 'flagged' : 'pass',
          expected: c.expect,
          reasons: report.reasons,
        };
      },
    })),
  };
}
