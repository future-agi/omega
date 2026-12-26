import type { JsonObject, ToolResult } from "@omega/core";

/** Who stopped a call before it ran: the approval gate, a PreToolUse hook, the sandbox inside Omega's own tool, or the call budget. */
export type StoppedBy = "gate" | "hook" | "sandbox" | "budget";

/** The marks core records on a call it did not make (`stopped-call-marks.test.ts` checks them against the real producers). */
export function stoppedBy(
  by: StoppedBy | undefined,
  error: string,
): Pick<ToolResult, "ok" | "content" | "error"> & { readonly metadata?: JsonObject } {
  const failed = { ok: false, content: null, error };
  switch (by) {
    case "gate":
      return {
        ...failed,
        content: { approval: "rejected", reason: error },
        metadata: { approval: { required: true, approved: false } },
      };
    case "hook":
      return { ...failed, metadata: { runtimeToolCallRefused: "beforeTool" } };
    case "sandbox":
      return { ...failed, metadata: { durationMs: 1, sandboxRefusal: "before_run" } };
    case "budget":
      return { ...failed, metadata: { runtimeToolCallBudgetDenied: true } };
    default:
      return { ...failed, metadata: { durationMs: 1 } };
  }
}
