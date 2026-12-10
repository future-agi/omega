import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import { counterSharing } from "./call-counters.js";

/**
 * Internal hook key: a middleware that refuses model calls can report how many more it admits in a run.
 * It is a registered symbol, so a package that installs its own model-call gate can set it without a public export.
 */
export const MODEL_CALL_ROOM: unique symbol = Symbol.for("omega.modelCallRoom");

/** The hook: model calls the middleware still admits for the run in `context`; undefined when it sets no bound. */
export type ModelCallRoom = (context: RuntimeMiddlewareContext) => number | undefined;

/** Attach the hook as a non-enumerable property, so spreads and serialization leave it out. */
export function withModelCallRoom<T extends RuntimeMiddleware>(middleware: T, room: ModelCallRoom): T {
  return Object.defineProperty(middleware, MODEL_CALL_ROOM, { value: room, enumerable: false });
}

/**
 * The fewest model calls any middleware in the list still admits for the run; undefined when none sets a bound. An entry
 * that shares its counter with others (see `counterSharing`) admits its room divided by the number that share it.
 */
export function middlewareModelCallRoom(middleware: readonly RuntimeMiddleware[], context: RuntimeMiddlewareContext): number | undefined {
  let least: number | undefined;
  let sharing: number[] | undefined;
  for (const [index, entry] of middleware.entries()) {
    let room: unknown;
    // A hook that cannot be read or fails reports no room, so the caller holds back rather than overdraws.
    try {
      if (!Object.hasOwn(entry, MODEL_CALL_ROOM)) continue;
      const hook: unknown = (entry as { readonly [MODEL_CALL_ROOM]?: unknown })[MODEL_CALL_ROOM];
      if (typeof hook !== "function") continue;
      room = Reflect.apply(hook, entry, [context]);
    } catch { room = 0; }
    if (typeof room !== "number" || Number.isNaN(room)) continue;
    sharing ??= counterSharing(middleware, context);
    const admitted = Math.floor(room / sharing[index]!);
    least = least === undefined ? admitted : Math.min(least, admitted);
  }
  return least;
}
