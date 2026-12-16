// Service stand-in for controller specs: every method on the class prototype
// (own + inherited, `constructor` excluded) becomes a jest.fn(), so a spec no
// longer hand-lists the service's methods — adding one to the service does not
// require touching the spec. The return type intersects the class, so the
// mock passes to the controller constructor without an `as unknown as`.
//
// Known limitation: only PROTOTYPE methods are stubbed — class-field arrow
// functions (instance properties) are not seen — and nothing is validated
// against the real signature; a typo'd method name is a silent extra jest.fn,
// exactly like the hand-written literal it replaces.

/** The callable (public) keys of T — the ones mockService stubs. */
type MethodKeys<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? K : never;
}[keyof T];

/**
 * The class intersected with an explicit per-method `jest.Mock` mapping.
 * Intersecting (instead of remapping) keeps the mock assignable to the class
 * even when it has private members; the explicit keys (instead of a string
 * index signature) are what makes `mock.someMethod.mockResolvedValue`
 * resolve — TS ignores index signatures when typing dotted access.
 */
export type ServiceMock<T> = T & { [K in MethodKeys<T>]: jest.Mock };

export function mockService<T extends object>(
  ServiceClass: new (...args: never[]) => T,
): ServiceMock<T> {
  const mock: Record<string, jest.Mock> = {};
  for (
    let proto: object | null = ServiceClass.prototype as object;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor' || key in mock) continue;
      mock[key] = jest.fn();
    }
  }
  return mock as ServiceMock<T>;
}
