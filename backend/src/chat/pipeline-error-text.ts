// pipeline-error-text — the text a failed chat pipeline reports to the stream
// and persists on the record. Quota exhaustion is localized (the internal
// error is English); everything else keeps its own message.
import { QuotaExceededError } from '../quota/quota.service';
import type { ChatMessages } from './chat-messages';

export function pipelineErrorText(e: unknown, msgs: ChatMessages): string {
  return e instanceof QuotaExceededError
    ? msgs.quotaExceeded(e.dailyLimit)
    : e instanceof Error
      ? e.message
      : String(e);
}
