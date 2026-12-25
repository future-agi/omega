/**
 * The call a tool result answers, as it ran. It differs from the one in the model's message when a person changed the
 * arguments while approving it. The step a turn records is built from the turn's messages and results, so the call is
 * kept by its result, for as long as that result is.
 */
import type { ToolCall, ToolResult } from "../../../types.js";

const ranCalls = new WeakMap<ToolResult, ToolCall>();

export function rememberRanCall(result: ToolResult, call: ToolCall): void {
  ranCalls.set(result, call);
}

/** Undefined for a result nobody noted a call for. */
export function ranCallOf(result: ToolResult): ToolCall | undefined {
  return ranCalls.get(result);
}
