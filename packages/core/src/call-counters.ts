import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";

/**
 * Internal hook key: the counters a call-limit middleware adds one to for each call it admits. Two entries that report
 * the same counter object (the same middleware listed twice, or two limiters on one store and key) count each call
 * twice, so the room hooks divide their room by the number of entries that share a counter.
 */
export const CALL_COUNTERS: unique symbol = Symbol.for("omega.callCounters");

/** The hook: the counter objects one call debits for the run in `context` (of `toolName`, for a tool limit). */
export type CallCounters = (context: RuntimeMiddlewareContext, toolName?: string) => readonly object[];

/** Attach the hook as a non-enumerable property, so spreads and serialization leave it out. */
export function withCallCounters<T extends RuntimeMiddleware>(middleware: T, counters: CallCounters): T {
  return Object.defineProperty(middleware, CALL_COUNTERS, { value: counters, enumerable: false });
}

function entryCounters(entry: RuntimeMiddleware, context: RuntimeMiddlewareContext, toolNames: readonly (string | undefined)[]): Set<object> {
  const found = new Set<object>();
  try {
    if (!Object.hasOwn(entry, CALL_COUNTERS)) return found;
    const hook: unknown = (entry as { readonly [CALL_COUNTERS]?: unknown })[CALL_COUNTERS];
    if (typeof hook !== "function") return found;
    for (const toolName of toolNames) {
      const counters: unknown = Reflect.apply(hook, entry, [context, toolName]);
      if (Array.isArray(counters)) for (const counter of counters) if (typeof counter === "object" && counter !== null) found.add(counter);
    }
  } catch { /* an unreadable hook reports no shared counter; the room hook itself still bounds the entry */ }
  return found;
}

/**
 * For each list entry, by position: how many entries (itself included) debit a counter it debits, at least 1. A call
 * that passes every entry adds that many to the shared counter, so the entry's room is that many times too large.
 */
export function counterSharing(middleware: readonly RuntimeMiddleware[], context: RuntimeMiddlewareContext, toolNames: readonly (string | undefined)[] = [undefined]): number[] {
  const perEntry = middleware.map((entry) => entryCounters(entry, context, toolNames));
  const uses = new Map<object, number>();
  for (const counters of perEntry) for (const counter of counters) uses.set(counter, (uses.get(counter) ?? 0) + 1);
  return perEntry.map((counters) => Math.max(1, ...[...counters].map((counter) => uses.get(counter) ?? 1)));
}
