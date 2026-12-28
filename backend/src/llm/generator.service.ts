// GeneratorService — the NL2SQL-pipeline generators
// (generate_sql / generate_chart / generate_analysis / generate_predict /
// generate_guess_question / select_datasource / generate_filter; a dynamic
// generator is intentionally not included). Each is an async
// generator: it renders a prompt from an AiModelQuestion, streams the resolved
// LLM, forwards reasoning + content deltas, then emits a final `result` event
// (parsed JSON for the structured generators, accumulated text for analysis).
import { Injectable } from '@nestjs/common';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { LlmService } from './llm.service';
import type { TokenUsage } from './llm.service';
import { PromptService } from './prompt.service';
import { fenceUntrusted } from './prompt-fence';
import { extractNestedJson } from './extract-json';
import { parseSqlIntent } from './sql-intent';
import {
  mergeChartStyle,
  normalizeChartStyle,
  restyleTypeOptions,
  type ChartStyleType,
  type RestyleOutcome,
} from '../chart/chart-style';
import type {
  AiModelQuestion,
  ChartGenResult,
  FilterGenResult,
  GuessResult,
  PredictResult,
  SelectDsResult,
  SqlGenResult,
} from './ai-question';

/** A serialized message snapshot `{type, queryprism_system, content}`
 *  for the ChatLog.messages column. `queryprism_system` is the
 *  system flag for spliced prompts; this project never sets it → false. */
export interface SerializedMessage {
  type: string;
  queryprism_system: boolean;
  content: string;
}

/** The event stream every generator yields. `messages` is emitted
 *  first (the pre-stream prompt list, for startLog INSERT); `usage` carries the
 *  final-chunk token-usage snapshot (for endLog UPDATE). */
export type LlmGenEvent =
  | { type: 'messages'; messages: SerializedMessage[] }
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'result'; data: unknown };

@Injectable()
export class GeneratorService {
  constructor(
    private readonly llm: LlmService,
    private readonly prompt: PromptService,
  ) {}

  async *generateSql(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run('generate_sql', ctx, parseSqlResult, modelId);
  }

  async *generateChart(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run('generate_chart', ctx, parseChartResult, modelId);
  }

  async *generateAnalysis(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    // Free-text: no JSON parse; the result is the accumulated content.
    yield* this.run(
      'generate_analysis',
      ctx,
      (text) => ({ analysis: text }),
      modelId,
    );
  }

  async *generatePredict(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run('generate_predict', ctx, parsePredictResult, modelId);
  }

  async *generateGuessQuestion(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run('generate_guess_question', ctx, parseGuessResult, modelId);
  }

  async *selectDatasource(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run('select_datasource', ctx, parseSelectDsResult, modelId);
  }

  /** The row-permission filter re-generator. Takes the original SQL +
   *  the per-table WHERE fragments (ctx.filter) and asks the LLM to merge
   *  them into a new SQL. Uses its own `permissions_system` system prompt
   *  (NOT the shared base `system`) — the filter template is a dedicated
   *  system+user pair. ctx.history is NOT injected (only System + Human
   *  are sent, no conversation history). */
  async *generateFilter(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run(
      'permissions',
      ctx,
      parseFilterResult,
      modelId,
      'permissions_system',
    );
  }

  /** Chart restyle (chart/chart-style): asks the model which whitelisted
   *  style properties to change on an existing chart. Free text — the caller
   *  runs `parseRestyleResult`, which needs the CURRENT chart to merge the
   *  patch into. Uses its own `restyle_chart_system` system prompt; no
   *  history is injected. */
  async *restyleChart(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run(
      'restyle_chart',
      ctx,
      (text) => ({ text }),
      modelId,
      'restyle_chart_system',
    );
  }

  /** Style theme (chart/style-theme): asks the model for a design-token
   *  theme from a natural-language request, grounded by the enabled Agent
   *  Skills' design guides. Free text — the caller runs `parseStyleThemeResult`.
   *  Uses its own `style_theme_system` system prompt; no history is injected. */
  async *generateStyleTheme(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run(
      'style_theme',
      ctx,
      (text) => ({ text }),
      modelId,
      'style_theme_system',
    );
  }

  /** Intent cross-check (intent_check.enabled; default off): asks the LLM
   *  whether a candidate SQL faithfully answers the question. Emits
   *  { success, pass, reason } — success:false (or null) means the verdict
   *  is unusable and the caller must LET THE ROUND THROUGH (fail open). */
  async *generateIntentCheck(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run(
      'intent_check',
      ctx,
      parseIntentCheckResult,
      modelId,
      'intent_check_system',
    );
  }

  /** Keyword extraction — free TEXT, not
   *  JSON (never routed through extractNestedJson). The result is the raw
   *  trimmed answer; the caller interprets the ERROR:NOT_DATA_QUERY / EMPTY
   *  sentinels. ctx.history must be USER-ONLY (prior
   *  questions are extracted, not AI replies). */
  async *extractKeywords(
    ctx: AiModelQuestion,
    modelId?: number,
  ): AsyncGenerator<LlmGenEvent> {
    yield* this.run(
      'extract_keywords',
      ctx,
      (text) => ({ keywords: text.trim() }),
      modelId,
    );
  }

  // ------------------------------------------------------------------ shared

  /** Render the template, stream the LLM, forward deltas, then emit a final
   *  result parsed by `parse` (or `{ analysis: text }` when parse is null).
   *  `systemKey` overrides the shared base `system` block for generators
   *  that have their own system prompt (generateFilter → `permissions_system`). */
  private async *run(
    templateKey: string,
    ctx: AiModelQuestion,
    parse: (text: string) => unknown,
    modelId?: number,
    systemKey: string = 'system',
  ): AsyncGenerator<LlmGenEvent> {
    const messages = this.buildMessages(templateKey, ctx, systemKey);
    // Emit the pre-stream message list first so the caller can
    // startLog INSERT it before the stream begins.
    yield { type: 'messages', messages: this.serializeMessages(messages) };
    let content = '';
    for await (const chunk of this.llm.stream(messages, modelId)) {
      if (chunk.reasoning) yield { type: 'reasoning', delta: chunk.reasoning };
      if (chunk.content) {
        content += chunk.content;
        yield { type: 'content', delta: chunk.content };
      }
      // Forward the final-chunk usage snapshot for endLog UPDATE.
      if (chunk.usage) yield { type: 'usage', usage: chunk.usage };
    }
    yield { type: 'result', data: parse(content) };
  }

  /** Serialize the LangChain BaseMessage[] to the
   *  `{type, queryprism_system, content}` shape for the ChatLog.messages column.
   *  `queryprism_system` is the system flag, never set → false.
   *  Content is coerced to a string (multimodal blocks JSON-stringified). */
  private serializeMessages(msgs: BaseMessage[]): SerializedMessage[] {
    return msgs.map((m) => ({
      type: m._getType(),
      queryprism_system: false,
      content:
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    }));
  }

  /** Build the LangChain message list: system role + injected history + the
   *  rendered task prompt as the current user turn. History is injected as
   *  messages, not duplicated in the template
   *  text. `systemKey` selects which system template to render (default
   *  `system`; generateFilter passes `permissions_system`). */
  private buildMessages(
    templateKey: string,
    ctx: AiModelQuestion,
    systemKey: string = 'system',
  ): BaseMessage[] {
    const ctxMap = this.toContextMap(ctx);
    const messages: BaseMessage[] = [
      new SystemMessage(this.prompt.render(systemKey, ctxMap)),
    ];
    if (ctx.history) {
      for (const h of ctx.history) {
        messages.push(
          h.role === 'assistant'
            ? new AIMessage(h.content)
            : new HumanMessage(h.content),
        );
      }
    }
    messages.push(new HumanMessage(this.prompt.render(templateKey, ctxMap)));
    return messages;
  }

  /** Flatten the AiModelQuestion into the {token: string} map the templates
   *  consume. Compound fields (datasourceList) are stringified so their
   *  (otherwise empty) placeholders don't leave bare braces. History is not
   *  mapped: it is injected as messages by buildMessages. */
  private toContextMap(
    ctx: AiModelQuestion,
  ): Record<string, string | undefined> {
    const map: Record<string, string | undefined> = {
      lang: ctx.lang,
      queryprism_name: ctx.queryprismName,
      engine: ctx.engine,
      question: ctx.question,
      schema: fenceUntrusted(ctx.schema, 'schema'),
      sql: ctx.sql,
      sql_result: fenceUntrusted(ctx.sqlResult, 'query_result'),
      // generate_chart: the SQL round's chart-type as a suggestion to the
      // chart round ('none' when the context carries none).
      chart_type: ctx.chartType?.trim() || 'none',
      sample_data: fenceUntrusted(ctx.sampleData, 'sample_data'),
      datasource_list: ctx.datasourceList
        ? ctx.datasourceList
            .map(
              (d) =>
                `${d.id}. ${d.name}${d.description ? ` - ${d.description}` : ''}`,
            )
            .join('\n')
        : '',
      // The guess template uses {articles_number} to bound the count.
      // Default 4 when unset (e.g. fire-and-forget
      // cache-warmer which doesn't pass a count).
      articles_number: String(ctx.articlesNumber ?? 4),
      // Current server time — the anchor for relative time expressions
      // in the question ("today", "last month", YTD).
      current_datetime: renderCurrentDatetime(new Date(), ctx.timezone),
      // The per-table WHERE fragments (JSON-stringified) for generateFilter.
      filter: ctx.filter ?? '',
      // The runtime-matched custom-prompt body (empty when no
      // customPromptType was passed → renders as a blank line in the system
      // template, harmless).
      custom_prompt: ctx.customPrompt ?? '',
      // MetaDataImprove M4: matched metric calibers + naming-dictionary
      // standard translations (blank sections when nothing matched).
      metrics: ctx.metrics ?? '',
      naming_rules: ctx.namingRules ?? '',
      // Clarify: recalled-but-omitted tables the LLM may ask for.
      candidate_tables: ctx.candidateTables ?? '',
      // Values clarify resume: the user-picked filter conditions.
      confirmed_filters: ctx.confirmedFilters ?? '',
      // SQL retry loop: the rejected attempts fed back on a retry round.
      sql_feedback: fenceUntrusted(ctx.sqlFeedback, 'sql_feedback'),
      // Rewrite-once round of generate_analysis: the consistency flag.
      consistency_feedback: ctx.consistencyFeedback ?? '',
      // Chart restyle: fenced chart brief + sample rows, the editable
      // property list, the current style, the switchable types, the request.
      chart_context: ctx.chartContext ?? '',
      chart_sample_rows: ctx.chartSampleRows ?? '',
      style_schema: ctx.styleSchema ?? '',
      current_style: ctx.currentStyle ?? '',
      type_options: ctx.typeOptions ?? '',
      style_request: ctx.styleRequest ?? '',
      // Style theme: the (already fenced) skill design guides, the editable
      // token list, the theme to refine, the request.
      style_guides: ctx.styleGuides ?? '',
      theme_schema: ctx.themeSchema ?? '',
      current_theme: fenceUntrusted(ctx.currentTheme, 'current_theme'),
    };
    return map;
  }
}

// ----------------------------------------------------------------- parsers

/** Coerce an LLM JSON value to a string for result fields. Strings pass
 *  through; numbers/booleans stringify; objects/arrays/null/undefined → ''.
 *  Avoids `[object Object]` from naively calling String() on unknown. */
function asString(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

export function parseSqlResult(text: string): SqlGenResult | null {
  const j = extractNestedJson(text);
  if (!j || typeof j !== 'object') return null;
  const o = j as Record<string, unknown>;
  // MetaDataImprove rule 2: generate_sql may decline to write SQL and ask
  // for more tables instead of guessing. The prompt contract uses snake_case;
  // camelCase is accepted too so a model mirroring the result type works.
  // Without this mapping a need_clarify response degrades to an empty SQL
  // (the pipeline then fails with "SQL is empty" instead of pausing).
  const needClarify = o.need_clarify === true || o.needClarify === true;
  return {
    success: typeof o.success === 'boolean' ? o.success : true,
    sql: asString(o.sql),
    tables: Array.isArray(o.tables) ? o.tables.map((t) => String(t)) : [],
    chartType: asString(o['chart-type'] ?? o.chartType),
    brief: asString(o.brief),
    ...(needClarify
      ? { needClarify: true, reason: asString(o.reason) || undefined }
      : {}),
    // Optional intent declaration — a malformed one only skips the checks.
    ...(() => {
      const intent = parseSqlIntent(o.intent);
      return intent ? { intent } : {};
    })(),
  };
}

function parseChartResult(text: string): ChartGenResult | null {
  const j = extractNestedJson(text);
  if (!j || typeof j !== 'object') return null;
  const o = j as Record<string, unknown>;
  const chartType = asString(o.chartType ?? o['chart-type']);
  if (!chartType) return null;
  // Carry through every key except the chart-type ones (aliased above).
  const config: Record<string, unknown> = { ...o };
  delete config.chartType;
  delete config['chart-type'];
  return { chartType, config };
}

function parsePredictResult(text: string): PredictResult | null {
  const j = extractNestedJson(text);
  if (!j || typeof j !== 'object') return null;
  const o = j as Record<string, unknown>;
  return {
    predict: asString(o.predict),
    predictData: o.predict_data ?? o.predictData ?? null,
  };
}

function parseGuessResult(text: string): GuessResult | null {
  const j = extractNestedJson(text);
  if (!Array.isArray(j) && (!j || typeof j !== 'object')) return null;
  let questions: unknown;
  if (Array.isArray(j)) {
    questions = j;
  } else {
    questions = (j as Record<string, unknown>).questions;
  }
  if (!Array.isArray(questions)) return null;
  return { questions: questions.map((q) => String(q)) };
}

function parseSelectDsResult(text: string): SelectDsResult | null {
  const j = extractNestedJson(text);
  if (!j || typeof j !== 'object') return null;
  const o = j as Record<string, unknown>;
  const id = o.datasource_id ?? o.datasourceId;
  if (id === undefined || id === null) return null;
  const num = Number(id);
  if (Number.isNaN(num)) return null;
  return { datasourceId: num };
}

/** Current local date/time rendered for the generate_sql prompt — the
 *  anchor the model needs to resolve relative time expressions ("today",
 *  "last month", YTD) against real dates instead of guessing.
 *  Known limitation: with the default (empty `llm.timezone`) it carries the
 *  SERVER's timezone, which may differ
 *  from the user's; the SQL still executes in the database session's
 *  timezone, so time-zone-sensitive filters should verify both. */
export function renderCurrentDatetime(now = new Date(), timeZone = ''): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const zoned = zonedParts(now, timeZone);
  if (zoned) {
    return `${zoned.date} (${zoned.weekday}) ${zoned.time}, ${zoned.offset}`;
  }
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(
    now.getDate(),
  )}`;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][
    now.getDay()
  ];
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const off = -now.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const tz = `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${date} (${weekday}) ${time}, ${tz}`;
}

/** Wall-clock reading of `now` in an IANA zone. null for '' (the default: the
 *  server's own zone) or for a zone Intl rejects, so the caller keeps the
 *  server reading instead of failing the prompt. */
function zonedParts(
  now: Date,
  timeZone: string,
): { date: string; weekday: string; time: string; offset: string } | null {
  if (!timeZone) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    }).formatToParts(now);
  } catch {
    return null;
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][
    new Date(`${date}T00:00:00Z`).getUTCDay()
  ];
  // longOffset renders "GMT+08:00" (and a bare "GMT" for UTC).
  const raw = get('timeZoneName');
  const off = raw === 'GMT' ? '+00:00' : raw.replace(/^GMT/, '');
  if (!/^[+-]\d{2}:\d{2}$/.test(off)) return null;
  return {
    date,
    weekday,
    time: `${get('hour').padStart(2, '0')}:${get('minute')}`,
    offset: `UTC${off}`,
  };
}

/** Result of the optional intent cross-check. */
export interface IntentCheckResult {
  /** false when the parser could not produce a usable verdict. */
  success: boolean;
  /** The verdict itself; meaningful only when success. */
  pass: boolean;
  /** Short LLM explanation when pass is false. */
  reason: string;
  /** true on a malformed payload — callers fail OPEN on this. */
  error: boolean;
}

/** Parse the intent_check JSON. Anything without a real boolean `pass` is
 *  a failed parse (success:false + error:true) — NOT a rejection. */
export function parseIntentCheckResult(text: string): IntentCheckResult | null {
  const t = text
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    return { success: false, pass: false, reason: '', error: true };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { success: false, pass: false, reason: '', error: true };
  }
  const o = parsed as Record<string, unknown>;
  if (typeof o.pass !== 'boolean') {
    return { success: false, pass: false, reason: '', error: true };
  }
  return {
    success: true,
    pass: o.pass,
    reason: typeof o.reason === 'string' ? o.reason.trim() : '',
    error: false,
  };
}

/** Parse the restyle_chart JSON against the CURRENT chart. `type` is only
 *  honored inside the same family (bar / column / line), `title` when it is a
 *  non-empty string, and `style` is merged as a patch (a null value restores
 *  a property's default; invalid values are ignored). Returns null when the
 *  answer is unparseable or changes nothing — the caller treats both as a
 *  failed restyle. */
export function parseRestyleResult(
  text: string,
  current: RestyleOutcome,
): RestyleOutcome | null {
  const j = extractNestedJson(text);
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  let type: ChartStyleType = current.type;
  if (typeof o.type === 'string') {
    const next = o.type.trim().toLowerCase() as ChartStyleType;
    if (restyleTypeOptions(current.type).includes(next)) type = next;
  }
  const title =
    typeof o.title === 'string' && o.title.trim()
      ? o.title.trim().slice(0, 200)
      : current.title;
  const base = normalizeChartStyle(current.style, current.type);
  const style =
    o.style === undefined
      ? normalizeChartStyle(current.style, type)
      : mergeChartStyle(current.style, o.style ?? {}, type);
  const changed =
    type !== current.type ||
    title !== current.title ||
    JSON.stringify(style) !== JSON.stringify(base);
  return changed ? { type, title, style } : null;
}

/** Parse the generateFilter LLM response. The filter template
 *  returns `{"success":true,"sql":"..."}` or `{"success":false,"message":
 *  "..."}`. A null result (unparseable) means the merge output is unusable.
 *  A missing or non-boolean success is a failure (fail closed): the caller
 *  must not execute SQL whose row-permission merge cannot be trusted. */
function parseFilterResult(text: string): FilterGenResult | null {
  const j = extractNestedJson(text);
  if (!j || typeof j !== 'object') return null;
  const o = j as Record<string, unknown>;
  return {
    success: o.success === true,
    sql: asString(o.sql),
    message: asString(o.message) || undefined,
  };
}
