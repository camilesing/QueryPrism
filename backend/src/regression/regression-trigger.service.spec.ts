// RegressionTriggerService spec — the neutral port semantic/metric approvals
// use to schedule a regression run. Contract: a no-op before a runner is
// registered, a verbatim forward afterwards, and NEVER a throw into the
// approval transaction that called it.
import { Logger } from '@nestjs/common';
import { RegressionTriggerService } from './regression-trigger.service';

describe('RegressionTriggerService', () => {
  let trigger: RegressionTriggerService;
  let debugSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    trigger = new RegressionTriggerService();
    debugSpy = jest
      .spyOn(Logger.prototype, 'debug')
      .mockImplementation(() => undefined);
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    debugSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('is a safe no-op before a runner is registered', () => {
    expect(() => trigger.onApproval(3, 'metric', { id: 9 })).not.toThrow();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      'regression runner not registered; approval trigger for oid=3 ignored',
    );
  });

  it('forwards oid, entity type and detail verbatim to the registered runner', () => {
    const launcher = jest.fn();
    trigger.registerRunner(launcher);
    const detail = { id: 9, name: 'revenue' };
    trigger.onApproval(3, 'metric', detail);
    expect(launcher).toHaveBeenCalledTimes(1);
    expect(launcher).toHaveBeenCalledWith(3, 'metric', detail);
    expect(debugSpy).not.toHaveBeenCalled();
  });

  it('the latest registerRunner call wins (re-registration replaces the port)', () => {
    const first = jest.fn();
    const second = jest.fn();
    trigger.registerRunner(first);
    trigger.registerRunner(second);
    trigger.onApproval(1, 'field', {});
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(1, 'field', {});
  });

  it('never throws into the caller when the launcher throws an Error', () => {
    trigger.registerRunner(() => {
      throw new Error('queue is closed');
    });
    expect(() => trigger.onApproval(3, 'metric', {})).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(
      'regression trigger failed: queue is closed',
    );
  });

  it('stringifies a non-Error rejection reason', () => {
    trigger.registerRunner(() => {
      // Deliberate non-Error throw: the port must still log something useful.
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'ECONNRESET';
    });
    expect(() => trigger.onApproval(3, 'metric', {})).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(
      'regression trigger failed: ECONNRESET',
    );
  });
});
