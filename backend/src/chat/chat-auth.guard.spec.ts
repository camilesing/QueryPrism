import { ExecutionContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AssistantTokenGuard } from '../auth/assistant-token.guard';
import { ChatAuthGuard } from './chat-auth.guard';

describe('ChatAuthGuard', () => {
  // The guard only ever calls `canActivate`; a one-method stand-in per
  // dependency keeps the spec free of JwtService/AssistantService wiring.
  const jwt = { canActivate: jest.fn().mockResolvedValue(true) };
  const assistant = { canActivate: jest.fn().mockResolvedValue(true) };
  const context = (headers: Record<string, string>) =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ headers }) }),
    }) as unknown as ExecutionContext;

  let guard: ChatAuthGuard;

  beforeEach(async () => {
    jwt.canActivate.mockClear();
    assistant.canActivate.mockClear();
    guard = (
      await Test.createTestingModule({
        providers: [
          ChatAuthGuard,
          { provide: JwtAuthGuard, useValue: jwt },
          { provide: AssistantTokenGuard, useValue: assistant },
        ],
      }).compile()
    ).get(ChatAuthGuard);
  });

  it('routes an assistant-token request through the AssistantTokenGuard only', async () => {
    await expect(
      guard.canActivate(
        context({ 'x-queryprism-assistant-token': 'Assistant t' }),
      ),
    ).resolves.toBe(true);
    expect(assistant.canActivate).toHaveBeenCalledTimes(1);
    expect(jwt.canActivate).not.toHaveBeenCalled();
  });

  it('routes every other request through the JwtAuthGuard', async () => {
    await expect(guard.canActivate(context({}))).resolves.toBe(true);
    expect(jwt.canActivate).toHaveBeenCalledTimes(1);
    expect(assistant.canActivate).not.toHaveBeenCalled();
  });
});
