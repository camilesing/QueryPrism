import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AssistantTokenGuard } from './assistant-token.guard';

/** Guard for a route BOTH a login JWT and an `X-QUERYPRISM-ASSISTANT-TOKEN`
 *  may call: the header routes the request through AssistantTokenGuard (the
 *  embedded assistant / embedded page credential — the same check as
 *  /chat/assistant/start), anything else through the user JWT (JwtAuthGuard,
 *  honouring @Public()). Class-level on the chat routes: without it only the
 *  chat START accepted an assistant token, so an embedded assistant could
 *  open a chat but its question got 401. Method-level on GET /user/info: the
 *  type-4 embedded page loads its profile right after the certificate
 *  handshake with the assistant token alone, and the plain JwtAuthGuard
 *  bounced it to the 401 page. */
@Injectable()
export class AssistantOrJwtGuard implements CanActivate {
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
    // authenticate(), not canActivate(): this guard may sit on an @Public()
    //  route, and canActivate() would take that as "no check needed".
    return hasAssistantToken
      ? this.assistant.canActivate(context)
      : this.jwt.authenticate(context);
  }
}
