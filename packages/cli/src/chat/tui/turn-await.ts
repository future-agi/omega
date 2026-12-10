/**
 * turn-await — bound the pre-provider awaits of a turn by its cancel (and, for best-effort steps, a
 * deadline), so neither a slow `@file` read nor a slow memory backend can hold the shimmer after the
 * user pressed Esc, or for minutes before the model is even asked.
 *
 * The awaited operation is never cancelled here (it may not accept a signal); the TURN simply stops
 * waiting for it. Its late result is ignored, and its late rejection is observed so it cannot surface
 * as an unhandled rejection.
 */

export type TurnAwaitOutcome<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "aborted" }
  | { readonly kind: "timeout" };

export async function awaitUnlessStopped<T>(
  operation: Promise<T>,
  options: {
    readonly signal?: AbortSignal;
    /** Give up (and report `timeout`) after this long. Omit for no deadline. */
    readonly timeoutMs?: number;
  },
): Promise<TurnAwaitOutcome<T>> {
  const { signal, timeoutMs } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<TurnAwaitOutcome<T>>((resolve, reject) => {
      operation.then((value) => resolve({ kind: "value", value }), reject);
      if (signal !== undefined) {
        onAbort = () => resolve({ kind: "aborted" });
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}
