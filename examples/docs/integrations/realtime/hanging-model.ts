import { markTestFetch } from "@omega/core/testing";
/**
 * A stand-in for the model vendor that never answers, for the tests of the realtime pages.
 *
 * `withHangingModel(fn)` replaces `globalThis.fetch` while `fn` runs: every request stays open until
 * its abort signal fires, then rejects with the signal's reason. A turn committed inside `fn` is
 * therefore still running when the test interrupts it, as a long answer would be. Nothing leaves the
 * process.
 */
export async function withHangingModel<T>(fn: () => Promise<T>): Promise<{ result: T; requests: number }> {
  const previous = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = markTestFetch(((_input: unknown, init?: RequestInit) => {
    requests += 1;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }) as typeof fetch);
  try {
    return { result: await fn(), requests };
  } finally {
    globalThis.fetch = previous;
  }
}

/** Resolves after pending promise callbacks and timers of the current turn have run. */
export function settle(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
