// chat-messages — the zh/en strings the chat SSE pipeline shows the user:
// status `info` frames, `error`/fail payloads, and the pre-stream 404
// messages the controller returns as plain text. The language follows the
// question's own language (detect-language.ts); every locale other than
// zh-CN — en plus any unrecognized fallback like ja/ko — resolves to the
// English set. Interpolated messages are functions on the interface.
export interface ChatMessages {
  selectDatasource: string;
  generateSql: string;
  execSql: string;
  generateChart: string;
  generateAnalysis: string;
  generatePredict: string;
  datasourceNotSelected: string;
  noDatasource: string;
  datasourceRequired: string;
  unsupportedEngine: string;
  sqlGenNoResult: string;
  sqlGenFailed: string;
  sqlEmpty: string;
  sqlSafetyFailed: string;
  filterGenFailed: string;
  /** The filter merge result was unparseable or succeeded without SQL —
   *  unusable, so the unfiltered SQL must NOT be executed (fail closed). */
  filterMergeUnusable: string;
  /** A merged filter fragment is gone from the merged SQL (deleted, OR-wrapped
   *  or dead path) — the unfiltered SQL must NOT be executed (fail closed). */
  filterFragmentGone: string;
  /** The SQL references columns the user's column permissions deny. */
  columnPermissionDenied: (columns: string) => string;
  /** The execution hit the effective row cap — data may be incomplete. */
  resultTruncated: (limit: number) => string;
  /** The intent cross-check judged the SQL as not answering the question. */
  intentCheckFailed: string;
  /** `filter_value_domain` gate: a filter literal is outside its field's
   *  cached value domain (`value`, `field` = `table.column`). */
  filterValueNotInDomain: (value: string, field: string) => string;
  /** `join_fanout` gate: an aggregate JOIN on two columns that both hold
   *  duplicates (`left`, `right` = `table.column`). */
  joinFanout: (left: string, right: string) => string;
  filterSafetyFailed: string;
  sqlExecFailed: (detail: string) => string;
  /** SQL retry loop: a regeneration round is starting. `cause` is the
   *  rejected stage's own message (e.g. `SQL 执行失败: <detail>`). */
  sqlRetry: (round: number, max: number, cause: string) => string;
  /** The retry budget was spent; `cause` as above. */
  sqlRetryExhausted: (rounds: number, cause: string) => string;
  analysisNoResult: string;
  analysisNumbersFlagged: string;
  predictNoResult: string;
  secondaryNoResult: string;
  quickCmdMissingId: (cmd: string) => string;
  chatNotFound: (chatId: number) => string;
  recordNotFound: (rid: number) => string;
  recordNotClarifying: (rid: number) => string;
  clarifyAnswerRequired: string;
  clarifyTablesInvalid: string;
  clarifyTooManyTables: (max: number) => string;
  sqlSchemaInsufficient: string;
  /** The generic line with the model's own reason in front of it. */
  sqlSchemaInsufficientReason: (reason: string) => string;
  quotaExceeded: (limit: number) => string;
  /** SQL-vs-declared-intent checks (chat/sql-intent-verify.ts). */
  intentTopN: (want: number, got: number | null) => string;
  intentTimeRange: (literal: string, start: string, end: string) => string;
  intentTimeGrain: (grain: string) => string;
  intentComparison: () => string;
  intentGroupBy: (missing: string[]) => string;
}

const ZH_CN: ChatMessages = {
  selectDatasource: '正在选择数据源',
  generateSql: '正在生成SQL',
  execSql: '正在执行SQL',
  generateChart: '正在生成图表',
  generateAnalysis: '正在生成分析',
  generatePredict: '正在生成预测',
  datasourceNotSelected: '未能选择数据源',
  noDatasource: '未选择数据源',
  datasourceRequired: '请先选择数据源',
  unsupportedEngine: '不支持的数据源类型',
  sqlGenNoResult: 'SQL 生成未返回结果',
  sqlGenFailed: 'SQL 生成失败',
  sqlEmpty: 'SQL 为空',
  sqlSafetyFailed: 'SQL 安全校验失败',
  filterGenFailed: '行权限过滤条件生成失败',
  filterMergeUnusable: '行权限合并结果不可用，已拒绝执行未过滤的 SQL',
  filterFragmentGone: '行权限过滤片段未出现在合并后的 SQL 中，已拒绝执行',
  columnPermissionDenied: (columns) =>
    `引用了无权限的列（${columns}），已拒绝执行`,
  resultTruncated: (limit) =>
    `单次查询行数已达上限（${limit} 行），结果可能不完整`,
  intentCheckFailed: '生成的 SQL 与问题意图不一致',
  filterValueNotInDomain: (value, field) =>
    `筛选值「${value}」不在 ${field} 的取值范围内`,
  joinFanout: (left, right) =>
    `JOIN ${left} = ${right} 两侧列都有重复值，连接会放大行数，使聚合虚高`,
  filterSafetyFailed: '行权限 SQL 安全校验失败',
  sqlExecFailed: (detail) => `SQL 执行失败: ${detail}`,
  sqlRetry: (round, max, cause) =>
    `正在重新生成 SQL（第 ${round}/${max} 轮）：${cause}`,
  sqlRetryExhausted: (rounds, cause) => `已重试 ${rounds} 轮仍失败：${cause}`,
  analysisNoResult: '分析生成未返回结果',
  analysisNumbersFlagged: '回答中的某个数字与查询结果不一致，请以表格为准',
  predictNoResult: '预测生成未返回结果',
  secondaryNoResult: '该记录缺少SQL执行结果，无法分析',
  quickCmdMissingId: (cmd) => `请指定记录ID，如 /${cmd} 100`,
  chatNotFound: (chatId) => `对话 #${chatId} 不存在`,
  recordNotFound: (rid) => `记录 #${rid} 不存在`,
  recordNotClarifying: (rid) => `记录 #${rid} 不在待澄清状态`,
  clarifyAnswerRequired: '请选择候选表、填写补充说明，或选择跳过',
  clarifyTablesInvalid: '所选表不在澄清候选列表中',
  clarifyTooManyTables: (max) => `最多只能选择 ${max} 张表`,
  sqlSchemaInsufficient: '当前选定的表不足以回答该问题，请调整所选表后重试',
  sqlSchemaInsufficientReason: (reason) =>
    `${reason}\n请调整所选表后重试。`,
  quotaExceeded: (limit) =>
    `今日 LLM 交互字数预算（${limit} 字）已用完，请明天再试或联系管理员调整`,
  intentTopN: (want, got) =>
    `问题要求最多 ${want} 行，但最外层 LIMIT ${got === null ? '缺失' : `为 ${got}`}`,
  intentTimeRange: (literal, start, end) =>
    `日期字面量 ${literal} 不在声明的时间范围 ${start} ~ ${end} 内`,
  intentTimeGrain: (grain) =>
    `声明的时间粒度是 ${grain}，但外层 GROUP BY 没有按该粒度分组`,
  intentComparison: () => '声明为同期对比，但 SQL 中只出现了一个时间窗口',
  intentGroupBy: (missing) =>
    `声明按 ${missing.join('、')} 分组，但外层 GROUP BY 未包含`,
};

const EN: ChatMessages = {
  selectDatasource: 'Selecting datasource',
  generateSql: 'Generating SQL',
  execSql: 'Executing SQL',
  generateChart: 'Generating chart',
  generateAnalysis: 'Generating analysis',
  generatePredict: 'Generating prediction',
  datasourceNotSelected: 'Could not select a datasource',
  noDatasource: 'No datasource is selected',
  datasourceRequired: 'Select a datasource first',
  unsupportedEngine: 'Unsupported datasource type',
  sqlGenNoResult: 'SQL generation returned no result',
  sqlGenFailed: 'SQL generation failed',
  sqlEmpty: 'SQL is empty',
  sqlSafetyFailed: 'SQL safety check failed',
  filterGenFailed: 'Row-permission filter generation failed',
  filterMergeUnusable:
    'Row-permission merge produced an unusable result; unfiltered SQL was rejected',
  filterFragmentGone:
    'Row-permission filter fragments are missing from the merged SQL; rejected',
  columnPermissionDenied: (columns) =>
    `Query references columns without permission (${columns}); rejected`,
  resultTruncated: (limit) =>
    `Row cap reached (${limit} rows); the result may be incomplete`,
  intentCheckFailed: 'Generated SQL does not match the question intent',
  filterValueNotInDomain: (value, field) =>
    `Filter value '${value}' is not one of the possible values of ${field}`,
  joinFanout: (left, right) =>
    `JOIN ${left} = ${right} joins on columns with duplicate values on both sides — the join inflates the row count and the aggregate`,
  filterSafetyFailed: 'Row-permission SQL safety check failed',
  sqlExecFailed: (detail) => `SQL execution failed: ${detail}`,
  sqlRetry: (round, max, cause) =>
    `Regenerating SQL (round ${round}/${max}): ${cause}`,
  sqlRetryExhausted: (rounds, cause) =>
    `Still failing after ${rounds} retry round(s): ${cause}`,
  analysisNoResult: 'Analysis returned no result',
  analysisNumbersFlagged:
    'A figure in this answer does not match the query result — trust the table',
  predictNoResult: 'Prediction returned no result',
  secondaryNoResult: 'The record has no SQL result to analyze yet',
  quickCmdMissingId: (cmd) => `Specify a record id, e.g. /${cmd} 100`,
  chatNotFound: (chatId) => `Chat #${chatId} not found`,
  recordNotFound: (rid) => `Record #${rid} not found`,
  recordNotClarifying: (rid) =>
    `Record #${rid} is not waiting for a clarification answer`,
  clarifyAnswerRequired: 'Pick candidate tables, add a supplement, or skip',
  clarifyTablesInvalid: 'Selected tables are not in the clarify candidates',
  clarifyTooManyTables: (max) => `Pick at most ${max} tables`,
  sqlSchemaInsufficient:
    'The selected tables cannot answer this question; adjust the selection and retry',
  sqlSchemaInsufficientReason: (reason) =>
    `${reason}\nAdjust the selected tables and retry.`,
  quotaExceeded: (limit) =>
    `Daily LLM interaction character budget (${limit}) exhausted — try again tomorrow or ask an admin to raise it`,
  intentTopN: (want, got) =>
    `The question caps the result at ${want} rows, but the outermost LIMIT is ${
      got === null ? 'missing' : got
    }`,
  intentTimeRange: (literal, start, end) =>
    `The date literal ${literal} lies outside the declared time range ${start} ~ ${end}`,
  intentTimeGrain: (grain) =>
    `The declared time grain is ${grain}, but the outer GROUP BY does not group by it`,
  intentComparison: () =>
    'Declared as a period comparison, but the SQL holds a single time window',
  intentGroupBy: (missing) =>
    `Declared grouping by ${missing.join(', ')}, but the outer GROUP BY lacks it`,
};

/** Resolve the message set for a language tag: 'zh-CN' → Chinese, anything
 *  else → English. */
export function chatMessages(lang: string): ChatMessages {
  return lang === 'zh-CN' ? ZH_CN : EN;
}
