import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import { counterSharing } from "./call-counters.js";

/**
 * Internal hook key: a middleware that refuses tool calls can report how many more calls of a tool it admits in a run.
 * It is a registered symbol, so a package that installs its own tool-call gate can set it without a public export.
 */
export const TOOL_CALL_ROOM: unique symbol = Symbol.for("omega.toolCallRoom");

/** The hook: calls of `toolName` the middleware still admits for the run in `context`; undefined when it sets no bound. */
export type ToolCallRoom = (context: RuntimeMiddlewareContext, toolName: string) => number | undefined;

/** Attach the hook as a non-enumerable property, so spreads and serialization leave it out. */
export function withToolCallRoom<T extends RuntimeMiddleware>(middleware: T, room: ToolCallRoom): T {
  return Object.defineProperty(middleware, TOOL_CALL_ROOM, { value: room, enumerable: false });
}

/** The room `entry` reports for `toolName`: undefined when it sets no bound, 0 when its hook cannot be read or fails. */
function entryToolCallRoom(entry: RuntimeMiddleware, context: RuntimeMiddlewareContext, toolName: string): number | undefined {
  let room: unknown;
  // A hook that cannot be read or fails reports no room, so the caller holds back rather than overdraws.
  try {
    if (!Object.hasOwn(entry, TOOL_CALL_ROOM)) return undefined;
    const hook: unknown = (entry as { readonly [TOOL_CALL_ROOM]?: unknown })[TOOL_CALL_ROOM];
    if (typeof hook !== "function") return undefined;
    room = Reflect.apply(hook, entry, [context, toolName]);
  } catch { room = 0; }
  return typeof room !== "number" || Number.isNaN(room) ? undefined : room;
}

/**
 * Whether every middleware in the list still admits one call of each of `names` for the run. A middleware that bounds
 * several of the names (a limit on all tools) must have room for all of them, since one shared count admits them; an
 * entry that shares its counter with others (see `counterSharing`) needs that many times the room.
 */
export function middlewareToolCallRoomsFit(middleware: readonly RuntimeMiddleware[], context: RuntimeMiddlewareContext, names: readonly string[]): boolean {
  const unique = [...new Set(names)];
  let sharing: number[] | undefined;
  for (const [index, entry] of middleware.entries()) {
    const rooms: number[] = [];
    for (const name of unique) {
      const room = entryToolCallRoom(entry, context, name);
      if (room !== undefined) rooms.push(room);
    }
    if (rooms.length === 0) continue;
    sharing ??= counterSharing(middleware, context, unique);
    if (rooms.some((room) => room < rooms.length * sharing![index]!)) return false;
  }
  return true;
}
