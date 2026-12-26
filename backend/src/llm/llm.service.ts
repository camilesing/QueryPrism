// LlmService — the chat-model factory + streaming + reasoning extraction.
// Self-contained (mirrors EmbeddingService): it queries the AiModel table
// directly and AES-decrypts the apiKey, rather than depending on
// AiModelService. That keeps AiModelModule → LlmModule a one-way dependency
// (AiModelService.testStatus calls back into here for a real connectivity
// probe).
//
// Supplier routing: the AiModel.protocol column stores the numeric protocol
// id. Native ids (3..20) route through CHAT_MODEL_FACTORIES
// (chat-model-registry.ts — LangChain provider classes: ChatZhipuAI,
// ChatAnthropic, …); protocol 'azure' switches to AzureChatOpenAI; anything
// else (1/2/legacy) stays on the OpenAI-compatible base_url path
// (openai/tongyi-compat/vllm/ollama-compat/deepseek-compat/qwen…).
// Reasoning is surfaced two ways — DeepSeek-style  think…/think  tags
// interleaved in `content` (split by ReasoningParser) and Qwen-style
// `reasoning_content` in additional_kwargs (read directly).
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatOpenAI, AzureChatOpenAI } from '@langchain/openai';
import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { CHAT_MODEL_FACTORIES } from './chat-model-registry';
import type { AiModel } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { decrypt } from '../common/utils/aes';
import { ReasoningParser } from './reasoning';
import { tr } from '../common/i18n/translate';

/** P2-5: reserved id for the env-config fallback model row fabricated in
 *  resolveModel() — autoincrement ids start at 1, so 0 can never collide
 *  with a stored AiModel. */
export const ENV_FALLBACK_MODEL_ID = 0;

/** Upper bound on the one-token connectivity probe (MODEL-05). The provider
 *  SDKs set no connection timeout of their own — the OpenAI client waits 10
 *  minutes, and an ftp:// / file:// api_domain or a non-routable IP sat in the
 *  OS connect for 100+s, past the admin page's own 100s request timeout. */
export const CONNECTIVITY_TEST_TIMEOUT_MS = 8_000;

/** A single streamed token group: visible content + reasoning (either may be
 *  empty for a given chunk). `usage` is set on the final chunk when
 *  the provider emits LangChain's `usage_metadata` (DeepSeek/OpenAI attach it
 *  to the last AIMessageChunk); camelCase to match the ChatLog column + the
 *  getRecordUsage reader (deliberately NOT snake_case). */
export interface LlmStreamChunk {
  content: string;
  reasoning: string;
  usage?: TokenUsage;
}

/** Token-usage snapshot in QueryPrism's camelCase shape (the
 *  ChatLog.tokenUsage JSONB column + getRecordUsage reader both use this). */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** Minimal structural view of a chat model the service can stream from.
 *  ChatOpenAI / AzureChatOpenAI satisfy it (their `.stream()` returns an
 *  async-iterable ReadableStream); tests can pass a fake async iterable. */
export interface ChatLike {
  stream(
    messages: BaseMessage[] | unknown[],
  ): Promise<AsyncIterable<ChatChunk>>;
}

/** Minimal structural view of a streamed chunk. */
export interface ChatChunk {
  content: string | object | unknown[];
  additional_kwargs?: Record<string, unknown>;
  /** LangChain's AIMessageChunk.usage_metadata (final chunk only). */
  usage_metadata?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

export interface ResolvedModel {
  model: AiModel;
  chat: ChatLike;
}

/** Coerce a chunk's content to a plain string (text models send a string;
 *  multimodal sends an array of blocks — we only forward text here). */
function contentToString(content: unknown): string {
  return typeof content === 'string' ? content : '';
}

@Injectable()
export class LlmService {
  private readonly logger = new Logger(LlmService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /** Cheap sync hint: is the env-config default key present? For a definitive
   *  DB-backed check (including workspace-mapped models) use resolveModel(). */
  get available(): boolean {
    return Boolean(this.config.get<string>('llm.apiKey'));
  }

  private aesKey(): string {
    // P2-5: a missing key used to flow into decrypt() → deriveKey() and die
    // with an opaque crypto error — fail HERE with the actionable message.
    const key = this.config.get<string>('aes.key');
    if (!key) {
      throw new Error(tr('llm.aes_key_missing'));
    }
    return key;
  }

  /** Build a chat model from a stored AiModel row. Decrypts the apiKey and
   *  routes: native protocol ids (3..20) through CHAT_MODEL_FACTORIES
   *  (LangChain provider classes), azure → AzureChatOpenAI, everything else
   *  → ChatOpenAI with an OpenAI-compatible base_url. */
  getChatModel(model: AiModel, apiKey: string): ChatLike {
    const modelName = model.baseModel || model.name;
    const factory = CHAT_MODEL_FACTORIES[model.protocol];
    if (factory) return factory(model, apiKey);
    if (model.protocol === 'azure') {
      return new AzureChatOpenAI({
        apiKey,
        model: modelName,
        streaming: true,
      }) as unknown as ChatLike;
    }
    return new ChatOpenAI({
      apiKey,
      model: modelName,
      configuration: model.apiDomain ? { baseURL: model.apiDomain } : undefined,
      streaming: true,
    }) as unknown as ChatLike;
  }

  /** Resolve a usable model: by id → by default flag → env-config default.
   *  Returns null when no model + no apiKey is available (callers degrade
   *  gracefully). */
  async resolveModel(modelId?: number): Promise<ResolvedModel | null> {
    let row: AiModel | null = null;
    if (modelId) {
      row = await this.prisma.aiModel.findUnique({ where: { id: modelId } });
    }
    if (!row) {
      row = await this.prisma.aiModel.findFirst({
        where: { defaultModel: true },
      });
    }
    if (row && row.apiKey) {
      const apiKey = decrypt(row.apiKey, this.aesKey());
      if (apiKey) return { model: row, chat: this.getChatModel(row, apiKey) };
    }
    // Fall back to the env-config default model (no DB row needed).
    const envKey = this.config.get<string>('llm.apiKey') ?? '';
    if (envKey) {
      const domain = this.config.get<string>('llm.apiDomain') ?? '';
      const name = this.config.get<string>('llm.defaultModel') || 'gpt-4o-mini';
      // P2-5: id 0 is the RESERVED id for this env-fallback row — autoincrement
      // ids start at 1, so 0 can never collide with a stored AiModel. It is
      // an explicit sentinel now, not an accidental fabrication.
      const fake: AiModel = {
        id: ENV_FALLBACK_MODEL_ID,
        supplier: this.config.get<string>('llm.defaultSupplier') ?? 'openai',
        name,
        modelType: 'llm',
        baseModel: name,
        defaultModel: true,
        apiKey: envKey,
        apiDomain: domain || null,
        protocol: 'openai',
        config: null,
        status: 'active',
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return { model: fake, chat: this.getChatModel(fake, envKey) };
    }
    return null;
  }

  /** Core streaming + reasoning extraction. Iterates the chat model's stream,
   *  forwards Qwen reasoning_content directly, and runs DeepSeek-style
   *  content tags through the ReasoningParser. Public so callers (and tests)
   *  can supply a pre-built / fake chat. */
  async *streamWith(
    chat: ChatLike,
    messages: BaseMessage[] | unknown[],
  ): AsyncGenerator<LlmStreamChunk> {
    const parser = new ReasoningParser();
    const stream = await chat.stream(messages);
    for await (const chunk of stream) {
      const reasoning = chunk.additional_kwargs?.reasoning_content;
      if (typeof reasoning === 'string' && reasoning) {
        yield { content: '', reasoning };
      }
      const content = contentToString(chunk.content);
      if (content) {
        const r = parser.feed(content);
        if (r.contentDelta) yield { content: r.contentDelta, reasoning: '' };
        if (r.reasoningDelta)
          yield { content: '', reasoning: r.reasoningDelta };
      }
      // Providers attach usage_metadata to the final AIMessageChunk
      // (LangChain standard). Map snake_case → camelCase (ChatLog column shape).
      // Some providers omit total_tokens — derive it instead of logging 0.
      if (chunk.usage_metadata) {
        const promptTokens = chunk.usage_metadata.input_tokens ?? 0;
        const completionTokens = chunk.usage_metadata.output_tokens ?? 0;
        yield {
          content: '',
          reasoning: '',
          usage: {
            promptTokens,
            completionTokens,
            totalTokens:
              chunk.usage_metadata.total_tokens ??
              promptTokens + completionTokens,
          },
        };
      }
    }
    const f = parser.flush();
    if (f.contentDelta || f.reasoningDelta) {
      yield { content: f.contentDelta, reasoning: f.reasoningDelta };
    }
  }

  /** Stream a chat completion from the resolved model. Throws if no model is
   *  configured. */
  async *stream(
    messages: BaseMessage[] | unknown[],
    modelId?: number,
  ): AsyncGenerator<LlmStreamChunk> {
    const resolved = await this.resolveModel(modelId);
    if (!resolved) {
      throw new Error(tr('llm.model_no_apikey'));
    }
    yield* this.streamWith(resolved.chat, messages);
  }

  /** Non-streaming convenience: aggregate a stream into final content +
   *  reasoning. */
  async chat(
    messages: BaseMessage[] | unknown[],
    modelId?: number,
  ): Promise<{ content: string; reasoning: string }> {
    let content = '';
    let reasoning = '';
    for await (const c of this.stream(messages, modelId)) {
      content += c.content;
      reasoning += c.reasoning;
    }
    return { content, reasoning };
  }

  /** One-token connectivity probe for AiModelService.testStatus. Never throws
   *  — degrades to {success:false, message}. Bounded by
   *  CONNECTIVITY_TEST_TIMEOUT_MS: past the deadline the probe is left running
   *  (its late reply is discarded) and the caller gets the timeout message. */
  async testConnection(
    modelId?: number,
    timeoutMs: number = CONNECTIVITY_TEST_TIMEOUT_MS,
  ): Promise<{ success: boolean; message: string }> {
    try {
      const resolved = await this.resolveModel(modelId);
      if (!resolved) {
        return {
          success: false,
          message: tr('llm.model_no_apikey'),
        };
      }
      // Just confirm the model produces at least one chunk; we don't need its
      // content. The chat contract returns an async iterable (LangChain's
      // ReadableStream or a fake async iterable in tests).
      const probe = (async (): Promise<boolean> => {
        const stream = await resolved.chat.stream([new HumanMessage('ping')]);
        for await (const chunk of stream) {
          return chunk !== undefined;
        }
        return false;
      })();
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      });
      let outcome: boolean | 'timeout';
      try {
        outcome = await Promise.race([probe, deadline]);
      } finally {
        clearTimeout(timer);
      }
      if (outcome === 'timeout') {
        this.logger.warn(
          `LLM connectivity test: no reply within ${timeoutMs}ms`,
        );
        return {
          success: false,
          message: tr('llm.connection_timeout', {
            seconds: Math.round(timeoutMs / 1000),
          }),
        };
      }
      return outcome
        ? { success: true, message: tr('llm.connection_ok') }
        : { success: false, message: tr('llm.model_empty_response') };
    } catch (e) {
      // The raw text goes to the log; the admin sees the status + error name
      // (MODEL-08: an SDK error's message carries the upstream response body —
      // a loopback api_domain echoed this service's own 404 text back).
      const message = e instanceof Error ? e.message : String(e);
      this.logger.warn(`LLM connectivity test failed: ${message}`);
      return { success: false, message: summarizeLlmError(e) };
    }
  }
}

/** The caller-facing text of a failed LLM call: `<status> <ErrorName>` when
 *  the SDK attached an HTTP status (the message then also holds the response
 *  body, which is the provider's / an internal service's to disclose), else
 *  the message itself (a DNS or connection failure names the host it could
 *  not reach — that is what the admin needs), capped. */
export function summarizeLlmError(e: unknown): string {
  const err = e as {
    message?: unknown;
    name?: unknown;
    status?: unknown;
  } | null;
  const status = typeof err?.status === 'number' ? err.status : null;
  const name =
    typeof err?.name === 'string' && err.name !== 'Error' ? err.name : '';
  if (status !== null) return `${status}${name ? ` ${name}` : ''}`.trim();
  const message = e instanceof Error ? e.message : String(e);
  return message.length > 200 ? `${message.slice(0, 200)}…` : message;
}
