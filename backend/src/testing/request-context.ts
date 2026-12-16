// Request-context helpers for unit specs. Every tenant-scoped service reads
// the actor through RequestContext (AsyncLocalStorage), so a spec must run
// the call inside requestContextStorage.run(...) — these helpers replace the
// per-spec run()/withUser()/withRequestContext() wrappers.
import {
  requestContextStorage,
  type CurrentUserInfo,
  type RequestContextData,
} from '../common/context/request-context';

/**
 * Canonical test identities, matching the seed conventions: uid 1 is the
 * hardcoded system admin; weight 0 = ordinary member, non-zero = workspace
 * admin of the current workspace.
 */
export const TEST_USERS = {
  sysAdmin: { id: 1, account: 'admin', oid: 1, language: 'zh-CN', weight: 0 },
  wsAdmin: {
    id: 5,
    account: 'wsadmin',
    oid: 1,
    language: 'zh-CN',
    weight: 1,
  },
  member: { id: 7, account: 'member', oid: 1, language: 'zh-CN', weight: 0 },
} as const satisfies Record<string, CurrentUserInfo>;

/** A member identity with the given fields overridden. */
export function testUser(
  overrides: Partial<CurrentUserInfo> = {},
): CurrentUserInfo {
  return { ...TEST_USERS.member, ...overrides };
}

/** Identity used by the bare-oid shorthand below (legacy service-spec user). */
const TESTER: CurrentUserInfo = {
  id: 1,
  account: 'tester',
  oid: 1,
  language: 'zh-CN',
};

export type TestActor =
  | number // workspace oid, actor = uid 1 'tester' (no workspace weight set)
  | Partial<CurrentUserInfo>; // merged over uid 1 'tester' in oid 1, weight 0

/**
 * Run `fn` inside a request context for the given actor.
 *
 * Known limitation: the number form deliberately leaves `weight` undefined
 * (that is what the legacy run(oid, fn) wrappers did); the object form
 * defaults it to 0 like the legacy withUser() wrappers. Code that compares
 * `weight === 0` strictly sees the difference — pass weight explicitly when
 * the spec cares.
 */
export function runAs<T>(actor: TestActor, fn: () => Promise<T>): Promise<T> {
  const user: CurrentUserInfo =
    typeof actor === 'number'
      ? { ...TESTER, oid: actor }
      : { ...TESTER, weight: 0, ...actor };
  return requestContextStorage.run({ user } satisfies RequestContextData, fn);
}

/**
 * Proxy over a service so EVERY method call runs inside a request context.
 * Jest does not preserve an enterWith store across the beforeEach/test
 * boundary, which is why the datasource specs wrapped the service instead
 * of calling runAs per call.
 */
export function runAllInContext<T extends object>(
  target: T,
  actor: Partial<CurrentUserInfo> = {},
): T {
  const user = { ...TESTER, weight: 0, ...actor };
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value: unknown = Reflect.get(t, prop, receiver);
      if (typeof value !== 'function') return value;
      const fn = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]): unknown =>
        requestContextStorage.run({ user } satisfies RequestContextData, () =>
          fn.apply(t, args),
        );
    },
  });
}
