import { functionModel } from "@omega/core/testing";
import { agentId, call, toolText } from "./phase3.fixture.js";
import type { CreateOmegaAgentOptions } from "./types.js";

export const config = (root: string) => ({
  workspaceRoot: root, durableApprovals: true, delegatedApprovals: "suspend" as const,
  toolConcurrency: 1, maxModelCalls: 12,
  delegation: { subagents: [{ name: "writer", description: "writes", instructions: "Write only the requested files.", tools: ["file_write"] }] }
});
export function provider() {
  return functionModel({ id: "delegated-approval-fixture", respond(request) {
    const hasResult = (id: string) => request.messages.some((message) => message.role === "tool" && message.toolCallId === id);
    if (agentId(request) === "writer") {
      if (!hasResult("before")) return { toolCalls: [call("before", "file_write", { path: "before.txt", content: "first effect" })] };
      if (!hasResult("cw")) return { toolCalls: [
        call("same", "file_write", { path: "same.txt", content: "same-turn effect" }),
        call("cw", "file_write", { path: "approved.txt", content: "approved exact effect" })
      ] };
      return `writer result: ${toolText(request, "cw")}`;
    }
    if (!hasResult("delegate")) return { toolCalls: [call("delegate", "omega_delegate", { agent: "writer", task: "Write the requested files." })] };
    return `parent received: ${toolText(request, "delegate")}`;
  } });
}
export const approval: NonNullable<CreateOmegaAgentOptions["approval"]> = (request) => request.callId === "cw" ? "suspend" : true;
