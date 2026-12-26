import { ExecutionContext } from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AssistantTokenGuard } from './assistant-token.guard';
import { AssistantOrJwtGuard } from './assistant-or-jwt.guard';

describe('AssistantOrJwtGuard', () => {
  const jwt = {
    canActivate: jest.fn().mockResolvedValue(true),
    authenticate: jest.fn().mockResolvedValue(true),
  };
  const assistant = { canActivate: jest.fn().mockResolvedValue(true) };
  const guard = new AssistantOrJwtGuard(
    jwt as unknown as JwtAuthGuard,
    assistant as unknown as AssistantTokenGuard,
  );
  const context = (headers: Record<string, string>) =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ headers }) }),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    jwt.canActivate.mockClear();
    jwt.authenticate.mockClear();
    assistant.canActivate.mockClear();
  });

  it('routes an assistant-token request through the AssistantTokenGuard only', async () => {
    await expect(
      guard.canActivate(
        context({ 'x-queryprism-assistant-token': 'Assistant t' }),
      ),
    ).resolves.toBe(true);
    expect(assistant.canActivate).toHaveBeenCalledTimes(1);
    expect(jwt.authenticate).not.toHaveBeenCalled();
    expect(jwt.canActivate).not.toHaveBeenCalled();
  });

  it('routes every other request through the JWT check, bypassing @Public()', async () => {
    // authenticate() ignores @Public() — on GET /user/info the route IS
    // public (to slip the class guard), and canActivate() would let an
    // anonymous request through.
    await expect(guard.canActivate(context({}))).resolves.toBe(true);
    expect(jwt.authenticate).toHaveBeenCalledTimes(1);
    expect(jwt.canActivate).not.toHaveBeenCalled();
    expect(assistant.canActivate).not.toHaveBeenCalled();
  });

  it('surfaces a rejected JWT as-is', async () => {
    jwt.authenticate.mockResolvedValueOnce(false);
    await expect(guard.canActivate(context({}))).resolves.toBe(false);
  });
});
