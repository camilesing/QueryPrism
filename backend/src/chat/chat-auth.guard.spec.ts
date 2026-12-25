import { ExecutionContext } from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { AssistantTokenGuard } from '../../auth/assistant-token.guard';
import { ChatAuthGuard } from './chat-auth.guard';

describe('ChatAuthGuard', () => {
  const jwt = { canActivate: jest.fn().mockResolvedValue(true) };
  const assistant = { canActivate: jest.fn().mockResolvedValue(true) };
  const guard = new ChatAuthGuard(
    jwt as unknown as JwtAuthGuard,
    assistant as unknown as AssistantTokenGuard,
  );
  const context = (headers: Record<string, string>) =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ headers }) }),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    jwt.canActivate.mockClear();
    assistant.canActivate.mockClear();
  });

  it('routes an assistant-token request through the AssistantTokenGuard only', async () => {
    await expect(
      guard.canActivate(context({ 'x-queryprism-assistant-token': 'Assistant t' })),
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
