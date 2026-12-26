/**
 * How often a model call was already sent again by the layer above a retry wrapper.
 *
 * Two layers may send one call again: the runtime's own retry (`model-transient-retry.ts`), which is above, and
 * `createRetryingModelProvider`, which is below. The runtime stands down when the wrapper spent a retry. The other way
 * round the wrapper starts afresh for each of the runtime's attempts, so its `maxRetries` would hold per attempt and not
 * per call. It takes this count off, so a call is never sent more than `maxRetries` times again, whichever layer did it.
 *
 * An answer that has begun is paid for, so asking for it again is paid for again. `modelRetry` of the runtime with
 * `resendStreamCutAfterOutput` limits how often that happens, however the answers end: one that was cut is asked for again by
 * the runtime, one that went silent by the wrapper. The runtime hands down what is left, and the wrapper's error says how
 * many answers had begun. A request that brought no answer, refused or silent, is not one of them.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** What the layer above did with the current model call before this attempt. */
interface CallResends {
  readonly count: number;
  /** How many answers may still begin and be asked for again. */
  readonly begunLeft: number;
}
const sentAgain = new AsyncLocalStorage<CallResends>();

/** @internal Runs one attempt of a model call that the layer above has already sent again `count` times. */
export function inModelCallResends<T>(count: number, attempt: () => T): T {
  return inPaidCallResends(count, Number.POSITIVE_INFINITY, attempt);
}

/** @internal The same, when only `begunLeft` more answers may begin and be asked for again. Not exported from the package. */
export function inPaidCallResends<T>(count: number, begunLeft: number, attempt: () => T): T {
  return sentAgain.run({ count, begunLeft }, attempt);
}

/** @internal The retries left of `maxRetries` for the current model call. */
export function modelCallRetriesLeft(maxRetries: number): number {
  return Math.max(0, maxRetries - (sentAgain.getStore()?.count ?? 0));
}

/** @internal How many answers of the current model call may still begin and be asked for again. */
export function modelCallBegunLeft(): number {
  return sentAgain.getStore()?.begunLeft ?? Number.POSITIVE_INFINITY;
}

const begunBefore = new WeakMap<object, number>();
/** @internal Says on `error`, which ended an attempt, how many answers of its call had begun. */
export function noteBegunAnswers(error: unknown, begun: number): void {
  if (begun > 0 && error !== null && typeof error === "object") begunBefore.set(error, begun);
}
/** @internal How many answers had begun before the wrappers under this layer gave up with `error`. */
export function begunAnswersOf(error: unknown): number {
  return error !== null && typeof error === "object" ? (begunBefore.get(error) ?? 0) : 0;
}
