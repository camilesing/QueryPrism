// Spec for the dependency-free concurrency limiter. Mirrors the inline
// worker pool used by the embedding backfill (p-queue v9 is ESM-only and
// incompatible with the CJS backend).
//
// Workers are parked on manually released gates instead of setTimeout sleeps:
// every assertion below is about promise scheduling only, so the cases run in
// microtasks and cannot pass or fail depending on machine load (AIR: automatic,
// repeatable).
import { mapWithConcurrency } from './task-pool';

/** Resolves once every pending promise continuation has run. */
const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

describe('mapWithConcurrency', () => {
  it('runs every item and resolves on an empty input', async () => {
    const out: number[] = [];
    await mapWithConcurrency([], 3, (i) => {
      out.push(i);
      return Promise.resolve();
    });
    expect(out).toEqual([]);
  });

  it('processes all items', async () => {
    const out: number[] = [];
    await mapWithConcurrency([1, 2, 3, 4, 5], 2, (i) => {
      out.push(i);
      return Promise.resolve();
    });
    expect(out.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('never exceeds the concurrency limit — and fully uses it (10 items, limit 3)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const gates: Array<() => void> = [];
    const processed: number[] = [];
    const pool = mapWithConcurrency(
      Array.from({ length: 10 }, (_, i) => i),
      3,
      async (i) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => gates.push(resolve));
        inFlight--;
        processed.push(i);
      },
    );
    await flush();
    // Boundary: exactly `limit` workers are parked on their first item.
    expect(gates).toHaveLength(3);
    expect(inFlight).toBe(3);

    // Release one gate at a time: each release lets exactly one next item
    // start, so the in-flight count returns to — never crosses — the limit.
    while (gates.length > 0) {
      gates.shift()!();
      await flush();
      expect(inFlight).toBeLessThanOrEqual(3);
    }
    await pool;
    expect(processed).toHaveLength(10);
    expect(maxInFlight).toBe(3);
  });

  it('starts one worker per item when items < limit (no artificial serialization)', async () => {
    const gates: Array<() => void> = [];
    const started: number[] = [];
    const pool = mapWithConcurrency([1, 2], 10, async (i) => {
      started.push(i);
      await new Promise<void>((resolve) => gates.push(resolve));
    });
    await flush();
    // Both items began without waiting for one another; the worker count is
    // clamped to the item count, so no third start can ever appear.
    expect(started).toEqual([1, 2]);
    expect(gates).toHaveLength(2);
    gates.forEach((open) => open());
    await pool;
    expect(gates).toHaveLength(2);
  });

  it('runs sequentially when the limit is 0 or negative (clamped to one worker)', async () => {
    for (const limit of [0, -1]) {
      const gates: Array<() => void> = [];
      const started: number[] = [];
      const pool = mapWithConcurrency([1, 2, 3], limit, async (i) => {
        started.push(i);
        await new Promise<void>((resolve) => gates.push(resolve));
      });
      await flush();
      // Boundary: a non-positive limit still makes progress, one item at a time.
      expect(started).toEqual([1]);
      while (gates.length > 0) {
        gates.shift()!();
        await flush();
      }
      await pool;
      expect(started).toEqual([1, 2, 3]);
    }
  });

  it('propagates worker errors as a rejection', async () => {
    await expect(
      mapWithConcurrency([1], 1, () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
  });
});
