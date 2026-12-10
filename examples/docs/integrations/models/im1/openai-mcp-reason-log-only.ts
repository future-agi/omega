import type { ToolApprovalDecision, ToolApprovalRequest } from "@omega/core";

// A denial of the billing server's tools: the app records the reason, and the model sees the denial alone.
export const approveTool = (request: ToolApprovalRequest): ToolApprovalDecision => request.toolName.startsWith("mcp:billing/")
  ? { approved: false, reason: "billing tools are off limits for this agent", shareReasonWithModel: false }
  : { approved: true };
