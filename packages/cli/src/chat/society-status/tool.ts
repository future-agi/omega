import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { societyStatusReceipt } from "./receipts.js";
import type {
  CreateSocietyStatusToolOptions,
  SocietyStatusToolInput,
  SocietyStatusToolResult,
} from "./types.js";

export function createSocietyStatusTool(
  options: CreateSocietyStatusToolOptions,
): ToolDefinition<SocietyStatusToolInput, SocietyStatusToolResult> {
  return {
    name: "society_status",
    description:
      "Passively inspect Omega chat society, elastic fork-join, task distribution, background lanes, " +
      "shared brain, and latest workflow receipt posture. This tool is read-only and does not launch agents, " +
      "run a society, start background tasks, read/write the brain, mutate routing, or start a model turn.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("society_status", {
      title: "Society status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local society/task-distribution posture inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/society-status-tool" },
    }),
    execute(): SocietyStatusToolResult {
      const societyLanes = options.getSocietyLanes?.();
      return societyStatusReceipt({
        workspaceRoot: options.workspaceRoot,
        projectId: options.getProjectId(),
        sessionId: options.getSessionId(),
        model: options.getModel(),
        providerId: options.getProviderId(),
        tools: options.getTools(),
        subagents: options.getSubagents(),
        brain: options.getBrain?.(),
        routing: options.getRouting?.() ?? {},
        backgroundTasks: options.getBackgroundTasks?.() ?? [],
        ...(societyLanes !== undefined ? { societyLanes } : {}),
        taskTreeReceiptCount: options.getTaskTreeReceiptCount?.() ?? 0,
        lastWorkflowReceipt: options.getLastWorkflowReceipt?.(),
        flags: options.getFlags?.() ?? {},
      });
    },
  };
}
