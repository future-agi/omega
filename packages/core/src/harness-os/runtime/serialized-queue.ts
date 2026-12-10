// Omega Agent Harness OS - serialized operation queue (single-writer discipline).
//
// The kernels are documented single-threaded. Synchronous single-step kernel
// calls cannot interleave under the event loop, so they need no lock. But a
// COMPOUND async mutation - read state, `await` some I/O, then write - can
// interleave with another such sequence across the await and corrupt shared
// state. This is an async FIFO mutex: `run(fn)` waits its turn, runs `fn` to
// completion (even across awaits), then releases. No two `run` bodies overlap.
//
// This queue orders LOGICAL operations only. It never wraps a persistence write
// (those are synchronous write-through in persistence.ts) - mixing the two would
// let a queued stale write rename over a fresh sync write.

/** An async FIFO mutex. `run` bodies execute one at a time, in call order. */
export interface SerializedQueue {
  /** Enqueue `fn`; it runs only after all previously enqueued work settles. Rejections propagate to the caller. */
  run<T>(fn: () => T | Promise<T>): Promise<T>;
  /** Number of operations enqueued but not yet settled (includes the running one). */
  pending(): number;
}

/** Create a serialized operation queue. */
export function createSerializedQueue(): SerializedQueue {
  // The tail is a promise that resolves when all currently-queued work is done.
  // It never rejects (a failed op still releases the lock for the next one); the
  // caller's own returned promise carries the rejection.
  let tail: Promise<void> = Promise.resolve();
  let depth = 0;

  return {
    run<T>(fn: () => T | Promise<T>): Promise<T> {
      depth += 1;
      const result = tail.then(() => fn());
      tail = result.then(
        () => undefined,
        () => undefined
      ).finally(() => {
        depth -= 1;
      });
      return result;
    },
    pending(): number {
      return depth;
    }
  };
}
