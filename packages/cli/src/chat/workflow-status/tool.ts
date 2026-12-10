import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { workflowStatusReceipt } from "./receipts.js";
import type {
  CreateWorkflowStatusToolOptions,
  WorkflowStatusToolInput,
  WorkflowStatusToolResult,
} from "./types.js";

export function createWorkflowStatusTool(
  options: CreateWorkflowStatusToolOptions,
): ToolDefinition<WorkflowStatusToolInput, WorkflowStatusToolResult> {
  return {
    name: "workflow_status",
    description:
      "Passively inspect Omega chat workflow routing posture and latest settled route receipt: current route, " +
      "compact organism evidence, task-tree lane mix, organ coverage, merge-pending/continuation evidence, society/member-tool evidence, " +
      "browser-driver readiness, connector catalog posture, " +
      "and safe next controls. This tool is read-only and does not start model turns, run task trees, mutate routes, " +
      "or inspect files.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("workflow_status", {
      title: "Workflow status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local workflow route receipt inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/workflow-status-tool" },
    }),
    execute(): WorkflowStatusToolResult {
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      return workflowStatusReceipt({
        workspaceRoot: options.workspaceRoot,
        projectId: options.getProjectId(),
        sessionId: options.getSessionId(),
        route: options.getRoute(),
        tools: options.getTools(),
        mcpServers: options.getMcpServers?.() ?? [],
        taskTreeReceiptCount: options.getTaskTreeReceiptCount?.() ?? 0,
        ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
      });
    },
  };
}
