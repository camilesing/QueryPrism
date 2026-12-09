// chargeLlmGenerator — the ONE implementation of "charge a generator call
// against the subject's daily LLM character budget" (MetaDataImprove M7).
// `GeneratorService.run` emits `messages` BEFORE starting the provider
// stream, so the prompt is reserved before the LLM is called: an over-budget
// prompt throws QuotaExceededError and the provider never runs. Output
// `content` is added in `finally`; reasoning/thinking is NOT counted. A
// client disconnect closes the stream early, so a generated-but-not-consumed
// tail may go uncharged — acceptable for a cost guard.
//
// Shared by ChatService.withQuotaCharge (the chat pipeline) and
// ChartStyleService.restyle. A null subject (no identity attached) means
// "cannot charge, allow".
import type { LlmGenEvent } from '../llm/generator.service';
import type { QuotaService } from './quota.service';
import { countChars, countMessageChars } from './quota-policy';

export interface LlmChargeDeps {
  quota: Pick<QuotaService, 'currentSubject' | 'reserveChars' | 'chargeChars'>;
  /** Workspace to bill — resolved lazily, only once a subject exists. */
  oid: () => number;
  warn: (message: string) => void;
}

export async function* chargeLlmGenerator(
  deps: LlmChargeDeps,
  gen: AsyncGenerator<LlmGenEvent>,
): AsyncGenerator<LlmGenEvent> {
  const subject = deps.quota.currentSubject();
  if (!subject) {
    yield* gen;
    return;
  }
  const oid = deps.oid();
  let reserved = false;
  let outputChars = 0;
  try {
    for await (const ev of gen) {
      if (ev.type === 'messages' && !reserved) {
        reserved = true;
        const chars = countMessageChars(ev.messages);
        if (chars > 0) await deps.quota.reserveChars(oid, subject, chars);
      } else if (ev.type === 'content') {
        outputChars += countChars(ev.delta);
      }
      yield ev;
    }
  } finally {
    if (outputChars > 0) {
      try {
        await deps.quota.chargeChars(oid, subject, outputChars);
      } catch (e) {
        deps.warn(
          `quota output charge failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }
}
