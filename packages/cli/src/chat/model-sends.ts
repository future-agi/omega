/**
 * Tells a count of requests about each one that is really sent.
 *
 * A provider with a retry of its own (the gateway) may send one model call several times. Whoever counts the requests of
 * a call from outside sees only that the call failed. Its `fetch` knows.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const listener = new AsyncLocalStorage<() => void>();

/** Runs a step of a model call. `onSend` hears of every request that {@link reportSends} passes on meanwhile. */
export function hearSends<T>(onSend: () => void, step: () => T): T {
  return listener.run(onSend, step);
}

/** `fetchImpl` for a provider that sends nothing but model calls. */
export function reportSends(fetchImpl: typeof fetch): typeof fetch {
  return (input, init) => {
    if (init?.method === "POST") listener.getStore()?.();
    return fetchImpl(input, init);
  };
}
