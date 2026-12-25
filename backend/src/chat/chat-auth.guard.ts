import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AssistantTokenGuard } from '../auth/assistant-token.guard';

/** Class-level guard of the chat routes: an `X-QUERYPRISM-ASSISTANT-TOKEN`
 *  header authenticates the embedded-assistant caller (AssistantTokenGuard,
 *  the same check as /chat/assistant/start), anything else is the user JWT
 *  (JwtAuthGuard, honouring @Public()). Without it only the chat START
 *  accepted an assistant token — the embedded page then asked its question
 *  on /chat/question, which the plain JwtAuthGuard answered 401, so an
 *  embedded assistant could never answer. */
@Injectable()
export class ChatAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtAuthGuard,
    private readonly assistant: AssistantTokenGuard,
  ) {}

  canActivate(context: ExecutionContext): Promise<boolean> | boolean {
    const req = context
      .switchToHttp()
      .getRequest<
        Request & { headers?: Record<string, string | string[] | undefined> }
      >();
    const header = req?.headers?.['x-queryprism-assistant-token'];
    const hasAssistantToken = Array.isArray(header)
      ? header.length > 0
      : typeof header === 'string' && header.length > 0;
    return hasAssistantToken
      ? this.assistant.canActivate(context)
      : this.jwt.canActivate(context);
  }
}
