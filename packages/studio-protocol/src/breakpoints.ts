// Breakpoint request shape and parser (browser-safe: no Node or `@omega/core` imports).
import { StudioProtocolError } from "./errors.js";
import { isJsonObject } from "./json.js";

/** Nodes of the top-level workflow to pause before or after. Core refuses ones that could never fire. */
export interface StudioBreakpoints {
  readonly before?: readonly string[];
  readonly after?: readonly string[];
}

/** Shape only: lists of node ids. Whether a breakpoint can fire on the workflow is core's typed check. */
export function parseStudioBreakpoints(value: unknown): StudioBreakpoints {
  if (!isJsonObject(value) || Object.keys(value).some((key) => key !== "before" && key !== "after")) {
    throw new StudioProtocolError("invalid_breakpoint", "breakpoints must be an object with optional before and after node id lists", 400);
  }
  const parsed: { before?: readonly string[]; after?: readonly string[] } = Object.create(null);
  for (const side of ["before", "after"] as const) {
    const list = Object.hasOwn(value, side) ? value[side] : undefined;
    if (list !== undefined) {
      if (!Array.isArray(list) || !list.every((item): item is string => typeof item === "string" && item.trim() !== "")) {
        throw new StudioProtocolError("invalid_breakpoint", `breakpoints.${side} must be a list of node ids`, 400, { side });
      }
      parsed[side] = [...list];
    }
  }
  return parsed;
}
