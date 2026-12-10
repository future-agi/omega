import type { StudioRunView } from "@omega/studio-protocol";

/** Reconstruct the successful output without exposing internal step messages. */
export function taskHistory(run: StudioRunView, historyLength: number, v1: boolean): unknown[] {
  if (!Number.isSafeInteger(historyLength) || historyLength <= 0) return [];
  try {
    if (!run || typeof run.id !== "string" || !run.id || run.status !== "succeeded") return [];
    // The user message is not in the run view; restoring it needs a Studio projection (follow-up).
    const taskId = run.id, contextId = run.threadId ?? taskId;
    const output = run.output;
    const part = typeof output === "string" ? { text: output } : { data: { output: output ?? null } };
    const messages: unknown[] = [{
      ...(v1 ? {} : { kind: "message" }),
      role: v1 ? "ROLE_AGENT" : "agent",
      parts: [v1 ? part : { kind: "text" in part ? "text" : "data", ...part }],
      messageId: `${taskId}:agent`, taskId, contextId
    }];
    return messages.slice(-historyLength);
  } catch { return []; } // An unreadable run view has no reconstructible history.
}
