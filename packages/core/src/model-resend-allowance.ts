/**
 * How many more times the model call that runs now may be sent, as the retry layer around it counts.
 *
 * A provider that can mend a refused request and send it again (`anthropic-thinking-binding.ts`) asks here first, so
 * that request counts as one of the caller's retries. A call with no retry layer around it may be sent once more.
 */
import { AsyncLocalStorage } from "node:async_hooks";

interface Allowance {
  left: number;
}

const allowances = new AsyncLocalStorage<Allowance>();

/** Takes one resend for the current model call. False when the retry layer around it allows no more. */
export function takeModelResend(): boolean {
  const allowance = allowances.getStore();
  if (allowance === undefined) return true;
  if (allowance.left <= 0) return false;
  allowance.left -= 1;
  return true;
}

/** @internal One attempt of a retry layer that may still send the call `left` times again. */
export function createResendAllowance(left: number): {
  run<T>(work: () => T): T;
  iterate<T>(open: () => AsyncIterable<T>): AsyncIterable<T>;
  /** The resends the attempt took. */
  taken(): number;
} {
  const allowance: Allowance = { left };
  const run = <T>(work: () => T): T => allowances.run(allowance, work);
  return {
    run,
    async *iterate<T>(open: () => AsyncIterable<T>): AsyncIterable<T> {
      const iterator = run(() => open()[Symbol.asyncIterator]());
      let done = false;
      try {
        while (true) {
          const next = await run(() => iterator.next());
          if (next.done === true) {
            done = true;
            return;
          }
          yield next.value;
        }
      } finally {
        if (!done && iterator.return !== undefined) await run(() => iterator.return!());
      }
    },
    taken: () => left - allowance.left,
  };
}
