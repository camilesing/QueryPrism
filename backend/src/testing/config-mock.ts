// ConfigService stand-in for unit specs: a flat key → value table behind a
// jest.fn get(), so specs can both inject it and assert lookups. Unknown keys
// resolve to undefined exactly like the real ConfigService.
import type { ConfigService } from '@nestjs/config';

export type ConfigMock = ConfigService & { get: jest.Mock };

export function configFrom(values: Record<string, unknown>): ConfigMock {
  const get = jest.fn((key: string): unknown => values[key]);
  return { get } as unknown as ConfigMock;
}
