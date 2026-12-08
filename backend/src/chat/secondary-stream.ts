/** Secondary LLM streams (analysis / predict) of ChatService — what
 *  runAnalysis / runPredict used to duplicate verbatim: drain ONE generator
 *  call under the quota, forward reasoning / content deltas as the
 *  `<frame>` SSE frames, close the ChatLog row (mark it failed and rethrow
 *  on error), and collect the pieces. On top of it, the
 *  `analysis.rewrite_once` round.
 *
 *  Lives outside chat.service.ts (eslint max-lines baseline): ChatService
 *  hands its collaborators in through `SecondaryStreamDeps`. */
import type { AiModelQuestion, AnalysisResult } from '../llm/ai-question';
import type { LlmGenEvent, SerializedMessage } from '../llm/generator.service';
import type { TokenUsage } from '../llm/llm.service';
import type { Prisma } from '@prisma/client';
import type { QueryResult } from '../datasource/db-connector/db-connector.interface';
import type { ChatSseEvent } from './chat-sse-event';
import {
  checkAnswerConsistency,
  renderConsistencyFeedback,
  type ConsistencyKind,
  type ConsistencyReport,
} from './answer-consistency';

export type SecondaryKind = 'ANALYSIS' | 'PREDICT_DATA';

/** The ChatLog.detail payload an endLog may carry. */
export interface SecondaryLogDetail {
  reasoning: string;
  messages?: unknown;
  tokenUsage?: unknown;
  detail?: unknown;
}

export interface SecondaryStreamDeps {
  /** Start the generator for `kind` — ChatService picks generateAnalysis /
   *  generatePredict. */
  generate: (
    ctx: AiModelQuestion,
    modelId: number | undefined,
    kind: SecondaryKind,
  ) => AsyncGenerator<LlmGenEvent>;
  /** ChatService.withQuotaCharge. */
  charge: (gen: AsyncGenerator<LlmGenEvent>) => AsyncGenerator<LlmGenEvent>;
  startLog: (recordId: number, operate: string) => Promise<number>;
  endLog: (logId: number, opts: SecondaryLogDetail) => Promise<void>;
  triggerLogError: (logId: number) => Promise<void>;
  appendAiMessage: (
    preStream: SerializedMessage[] | undefined,
    content: string,
  ) => SerializedMessage[] | undefined;
  /** Write the report onto the ChatLog row (`detail.consistency`). */
  tagLog: (logId: number, report: ConsistencyReport) => Promise<void>;
  warn: (message: string) => void;
}

/** Check an answer's prose against the record's persisted query result. */
export function checkAnswer(
  text: string,
  qr: PersistedQueryResult,
  kind: ConsistencyKind = 'analysis',
): ConsistencyReport {
  return checkAnswerConsistency(text, qr?.rows, {
    truncated: qr?.truncated === true,
    kind,
  });
}

/** The SSE `info` frame that shows the live consistency banner. */
export function consistencyInfo(
  msg: string,
  report: ConsistencyReport,
): ChatSseEvent {
  return { type: 'info', data: { msg, kind: 'consistency', check: report } };
}

/** A report as a Prisma JSON column value (`ChatRecord.analysisCheck` /
 *  `predictCheck`, `ChatLog.detail`) — the typed interface has no index
 *  signature, so it is widened through `unknown`. */
export function toDetailJson(report: unknown): Prisma.InputJsonValue {
  return report as Prisma.InputJsonValue;
}

/** Append the AI turn to a pre-stream messages snapshot (null when no
 *  snapshot was captured — e.g. a generator that emitted no messages event). */
export function appendAiMessage(
  preStream: SerializedMessage[] | undefined,
  content: string,
): SerializedMessage[] | undefined {
  if (!preStream) return undefined;
  return [...preStream, { type: 'ai', queryprism_system: false, content }];
}

export interface SecondaryOutcome {
  reasoning: string;
  content: string;
  tokenUsage: TokenUsage | undefined;
  /** The parsed `result` event — AnalysisResult / PredictResult (null when
   *  the model produced nothing parseable). */
  result: unknown;
}

/** Drain one secondary call. Reasoning deltas always go out as `frame`
 *  frames; content deltas only when `streamContent` (the predict content is a
 *  JSON envelope and is never streamed — it only accumulates). */
export async function* streamSecondary(
  deps: SecondaryStreamDeps,
  logId: number,
  ctx: AiModelQuestion,
  modelId: number | undefined,
  kind: SecondaryKind,
  frame: 'analysis-result' | 'predict-result',
  streamContent: boolean,
): AsyncGenerator<ChatSseEvent, SecondaryOutcome> {
  let reasoning = '';
  let preStream: SerializedMessage[] | undefined;
  let content = '';
  let tokenUsage: TokenUsage | undefined;
  let result: unknown = null;
  try {
    for await (const ev of deps.charge(deps.generate(ctx, modelId, kind))) {
      if (ev.type === 'messages') {
        preStream = ev.messages;
      } else if (ev.type === 'reasoning') {
        reasoning += ev.delta;
        yield { type: frame, data: { reasoning_content: ev.delta } };
      } else if (ev.type === 'content') {
        content += ev.delta;
        if (streamContent) yield { type: frame, data: { content: ev.delta } };
      } else if (ev.type === 'usage') {
        tokenUsage = ev.usage;
      } else if (ev.type === 'result') {
        result = ev.data;
      }
    }
    await deps.endLog(logId, {
      reasoning,
      messages: deps.appendAiMessage(preStream, content),
      tokenUsage,
    });
  } catch (e) {
    await deps.triggerLogError(logId);
    throw e;
  }
  return { reasoning, content, tokenUsage, result };
}

/** The persisted query result of the record, as `ChatRecord.sqlExecResult`
 *  stores it (parsed by the caller). */
export type PersistedQueryResult = QueryResult | null;

/** `analysis.rewrite_once`: ONE extra generate_analysis round fed with the
 *  consistency flag. Emits `analysis-result { reset: true }` so the client
 *  drops the first text, streams the rewrite, then re-checks it. The
 *  rewrite is kept even when it is still flagged — its report then carries
 *  `rewritten: true`. When the round throws or yields nothing usable, the
 *  first answer is replayed in full (the client had already dropped it).
 *  The rewrite's own ChatLog row is tagged with the new report. */
export async function* rewriteAnalysisOnce(
  deps: SecondaryStreamDeps,
  rid: number,
  ctx: AiModelQuestion,
  modelId: number | undefined,
  qr: PersistedQueryResult,
  first: AnalysisResult,
  report: ConsistencyReport,
): AsyncGenerator<
  ChatSseEvent,
  { analysis: AnalysisResult; report: ConsistencyReport }
> {
  const logId = await deps.startLog(rid, 'ANALYSIS');
  yield { type: 'analysis-result', data: { reset: true } };
  // the client already dropped the first text — replay it, keep its report
  const replayFirst = async function* (): AsyncGenerator<
    ChatSseEvent,
    { analysis: AnalysisResult; report: ConsistencyReport }
  > {
    yield { type: 'analysis-result', data: { content: first.analysis } };
    await deps.tagLog(logId, report);
    return { analysis: first, report };
  };
  let out: SecondaryOutcome;
  try {
    out = yield* streamSecondary(
      deps,
      logId,
      { ...ctx, consistencyFeedback: renderConsistencyFeedback(report) },
      modelId,
      'ANALYSIS',
      'analysis-result',
      true,
    );
  } catch (e) {
    deps.warn(
      `analysis rewrite failed for record #${rid}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return yield* replayFirst();
  }
  const rewritten = (out.result as AnalysisResult | null) ?? null;
  if (!rewritten) return yield* replayFirst();
  const next: ConsistencyReport = {
    ...checkAnswer(rewritten.analysis, qr),
    rewritten: true,
  };
  await deps.tagLog(logId, next);
  return { analysis: rewritten, report: next };
}
