// eval-suites — the deterministic eval suite registry. Each case pins the
// output of one pure function under one input; the JSON baseline
// (src/eval/baseline.json) records them so behavior drift shows up as a
// diff in `pnpm run eval`.
//
// The suites cover the pipeline's decision helpers that have no unit-test
// safety net of their own for REGRESSION OUTPUT (their unit tests pin
// correctness; the eval pins the exact decisions a change produces):
//   - table-recall.rankTables           — the recall ordering users see
//   - llm/sql-feedback.renderSqlFeedback — the retry-prompt feedback block
//   - chat/answer-consistency           — answer-consistency reports
//   - chat/column-permission-verify      — column-permission rejections
//   - semantic/keyword-expansion         — alias-expanded keyword CSV
//
// Known limitations: outputs are whole-value snapshots, so a formatting-only
// change (e.g. feedback header wording) flags every case that embeds it;
// rewrite the baseline with `pnpm run eval:update` after reviewing the diff.
import { rankTables, type ScoredTable } from '../datasource/table-recall';
import {
  renderSqlFeedback,
  type RejectedSqlAttempt,
} from '../llm/sql-feedback';
import { checkAnswerConsistency } from '../chat/answer-consistency';
import { verifyColumnPermissions } from '../chat/column-permission-verify';
import { expandKeywordsWithAliases } from '../semantic/keyword-expansion';
import type { EvalSuite } from './eval-runner';

function scored(
  id: number,
  tableName: string,
  comment: string,
  vectorScore: number,
  keywordScore: number,
): ScoredTable {
  return { id, tableName, comment, vectorScore, keywordScore };
}

const attempt = (
  stage: RejectedSqlAttempt['stage'],
  sql: string,
  error: string,
): RejectedSqlAttempt => ({ stage, sql, error });

/** Result rows shared by the answer-consistency cases: an id, a name and a
 *  numeric column whose sum (22300.5) only a complete result can match. */
const SALES: unknown[][] = [
  [1, '张三', 12500.5],
  [2, '李四', 9800],
];

export const EVAL_SUITES: readonly EvalSuite[] = [
  {
    name: 'table-recall.rankTables',
    cases: [
      {
        name: 'explicit-mention-ranks-first',
        run: () =>
          rankTables(
            [
              scored(1, 'users', 'user table', 0.9, 0.2),
              scored(2, 'orders', 'order table', 0.4, 1.0),
              scored(3, 'products', 'product table', 0.8, 0.1),
            ],
            '查询订单数量',
            { alpha: 0.7, count: 3 },
          ),
      },
      {
        name: 'alpha-fuses-vector-over-keyword',
        run: () =>
          rankTables(
            [
              scored(1, 'users', 'user table', 0.95, 0.05),
              scored(2, 'orders', 'order table', 0.5, 0.5),
            ],
            '统计报表',
            { alpha: 0.9, count: 2 },
          ),
      },
      {
        name: 'count-caps-the-output',
        run: () =>
          rankTables(
            [
              scored(1, 'a', 'table a', 0.9, 0.0),
              scored(2, 'b', 'table b', 0.8, 0.0),
              scored(3, 'c', 'table c', 0.7, 0.0),
            ],
            '随便看看',
            { alpha: 0.5, count: 2 },
          ),
      },
    ],
  },
  {
    name: 'sql-feedback.renderSqlFeedback',
    cases: [
      {
        name: 'no-attempts-render-empty',
        run: () => renderSqlFeedback([]),
      },
      {
        name: 'attempts-render-in-order',
        run: () =>
          renderSqlFeedback([
            attempt('generate', '', 'model returned no SQL'),
            attempt('safety', 'SELECT * FROM users', 'disallowed statement'),
            attempt(
              'execute',
              'SELECT name FROM users',
              'column "name" does not exist',
            ),
          ]),
      },
      {
        name: 'long-error-is-truncated',
        run: () =>
          renderSqlFeedback([attempt('execute', 'SELECT 1', 'x'.repeat(600))]),
      },
    ],
  },
  {
    name: 'answer-consistency',
    cases: [
      {
        name: 'fabricated-headline-is-flagged',
        run: () => checkAnswerConsistency('总销售额为 88888 元', SALES),
      },
      {
        name: 'headline-matching-a-cell-stays-quiet',
        run: () => checkAnswerConsistency('销售额 12500.5 元，共 2 行', SALES),
      },
      {
        name: 'headline-matching-a-column-sum-stays-quiet',
        run: () => checkAnswerConsistency('总销售额为 22300.5 元', SALES),
      },
      {
        name: 'unit-converted-headline-is-compared-after-conversion',
        run: () => checkAnswerConsistency('总销售额为 2.23 万元', SALES),
      },
      {
        name: 'truncated-result-skips-column-sums',
        run: () =>
          checkAnswerConsistency('总销售额为 22300.5 元', SALES, {
            truncated: true,
          }),
      },
      {
        name: 'date-and-year-in-the-text-are-not-figures',
        run: () =>
          checkAnswerConsistency('2024年1月 华东销售额为 12500.5 元', SALES),
      },
      {
        name: 'refusal-with-rows-is-flagged',
        run: () =>
          checkAnswerConsistency('很抱歉，没有查询到相关数据。', SALES),
      },
      {
        name: 'refusal-without-rows-stays-quiet',
        run: () => checkAnswerConsistency('很抱歉，没有查询到相关数据。', []),
      },
      {
        name: 'no-number-stays-quiet',
        run: () => checkAnswerConsistency('整体表现平稳。', SALES),
      },
    ],
  },
  {
    name: 'column-permission-verify',
    cases: [
      {
        name: 'denied-column-is-rejected',
        run: () =>
          verifyColumnPermissions(
            'SELECT u.salary FROM users u',
            [{ table: 'users', denied: ['salary'] }],
            'MySQL',
          ),
      },
      {
        name: 'clean-sql-passes',
        run: () =>
          verifyColumnPermissions(
            'SELECT u.id FROM users u',
            [{ table: 'users', denied: ['salary'] }],
            'MySQL',
          ),
      },
      {
        name: 'no-denials-pass',
        run: () => verifyColumnPermissions('SELECT * FROM users', [], 'MySQL'),
      },
    ],
  },
  {
    name: 'keyword-expansion.expandKeywordsWithAliases',
    cases: [
      {
        name: 'table-alias-expands-the-keyword',
        run: () =>
          expandKeywordsWithAliases(
            '订单',
            [{ tableName: 'orders', aliases: ['订单', 'order'] }],
            [],
          ),
      },
      {
        name: 'field-alias-expands-the-keyword',
        run: () =>
          expandKeywordsWithAliases(
            '金额',
            [],
            [
              {
                tableName: 'orders',
                fieldName: 'amount',
                aliases: ['金额', 'pay_amount'],
              },
            ],
          ),
      },
      {
        name: 'unknown-keyword-passes-through',
        run: () =>
          expandKeywordsWithAliases(
            '用户',
            [{ tableName: 'orders', aliases: ['订单'] }],
            [],
          ),
      },
      {
        name: 'max-keywords-caps-the-csv',
        run: () =>
          expandKeywordsWithAliases(
            '订单,金额,用户,数量',
            [{ tableName: 'orders', aliases: ['订单', 'pay'] }],
            [],
            2,
          ),
      },
    ],
  },
];
