// Shared Prisma mock builder for unit specs. Test-only: never imported by
// production code (the no-restricted-imports block in eslint.config.ts
// guards this; tsconfig.build.json keeps the folder out of dist).
//
// Known limitation: this is a jest.fn() bag, NOT a fake database. Nothing is
// validated against the Prisma schema, calls are not scoped per model
// instance, and $transaction never rolls anything back. Specs still decide
// what every method resolves — this only replaces the hand-rolled
// scaffolding (the 36 copies of the "$transaction runs the callback against
// the same mock" shim and the per-spec Omit<...> & { jest.Mock } types).
import type { PrismaService } from '../database/prisma.service';

/** model name → method names turned into jest.fn(). */
export interface PrismaMockSpec {
  readonly [model: string]: readonly string[];
}

export interface PrismaCoreMock {
  $transaction: jest.Mock;
  $connect: jest.Mock;
  $disconnect: jest.Mock;
}

/** Per-model method bag: every listed method is a typed jest.Mock. */
export type PrismaMock<T extends PrismaMockSpec> = {
  [K in keyof T]: Record<T[K][number], jest.Mock>;
} & PrismaCoreMock;

function buildModels<T extends PrismaMockSpec>(
  models: T,
): Record<string, Record<string, jest.Mock>> {
  const bag: Record<string, Record<string, jest.Mock>> = {};
  for (const [model, methods] of Object.entries(models)) {
    bag[model] = Object.fromEntries(methods.map((m) => [m, jest.fn()]));
  }
  return bag;
}

/**
 * Build a PrismaService stand-in. Interactive transactions run the callback
 * against the SAME mock object (so tx.* calls are asserted through the
 * normal model mocks); the array form is Promise.all'd like the real client.
 * Override per spec with `prisma.$transaction.mockImplementation(...)`.
 */
export function createPrismaMock<const T extends PrismaMockSpec>(
  models: T,
): PrismaMock<T> {
  const bag = buildModels(models) as PrismaMock<T>;
  bag.$transaction = jest.fn((arg: unknown): unknown =>
    typeof arg === 'function'
      ? (arg as (client: unknown) => unknown)(bag)
      : Promise.all(arg as Promise<unknown>[]),
  );
  bag.$connect = jest.fn().mockResolvedValue(undefined);
  bag.$disconnect = jest.fn().mockResolvedValue(undefined);
  return bag;
}

/**
 * Variant for services whose transaction client is asserted separately from
 * the outer client: the callback receives `tx`, not `prisma`.
 */
export function createPrismaMockWithTx<
  const M extends PrismaMockSpec,
  const X extends PrismaMockSpec,
>(models: M, txModels: X): { prisma: PrismaMock<M>; tx: PrismaMock<X> } {
  const prisma = createPrismaMock(models);
  const tx = createPrismaMock(txModels);
  prisma.$transaction.mockImplementation((arg: unknown): unknown =>
    typeof arg === 'function'
      ? (arg as (client: unknown) => unknown)(tx)
      : Promise.all(arg as Promise<unknown>[]),
  );
  return { prisma, tx };
}

/** The single place a mock bag is cast to PrismaService for a constructor. */
export function asPrisma(mock: unknown): PrismaService {
  return mock as PrismaService;
}
