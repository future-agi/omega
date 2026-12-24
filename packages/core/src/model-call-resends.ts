/**
 * How often a model call was already sent again by the layer above a retry wrapper.
 *
 * Two layers may send one call again: the runtime's own retry (`model-transient-retry.ts`), which is above, and
 * `createRetryingModelProvider`, which is below. The runtime stands down when the wrapper spent a retry. The other way
 * round the wrapper starts afresh for each of the runtime's attempts, so its `maxRetries` would hold per attempt and not
 * per call. It takes this count off, so a call is never sent more than `maxRetries` times again, whichever layer did it.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const sentAgain = new AsyncLocalStorage<number>();

/** @internal Runs one attempt of a model call that the layer above has already sent again `count` times. */
export function inModelCallResends<T>(count: number, attempt: () => T): T {
  return sentAgain.run(count, attempt);
}

/** @internal The retries left of `maxRetries` for the current model call. */
export function modelCallRetriesLeft(maxRetries: number): number {
  return Math.max(0, maxRetries - (sentAgain.getStore() ?? 0));
}
