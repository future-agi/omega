import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { toolingStatusReceipt } from "./receipts.js";
import { toolingStatusModelProjection } from "../status-tool-model-projection.js";
import type {
  CreateToolingStatusToolOptions,
  ToolingStatusToolInput,
  ToolingStatusToolResult,
} from "./types.js";

export function createToolingStatusTool(
  options: CreateToolingStatusToolOptions,
): ToolDefinition<ToolingStatusToolInput, ToolingStatusToolResult> {
  return {
    name: "tooling_status",
    description:
      "Passively inspect Omega chat tooling posture: live model-callable tools, MCP bridge inventory, " +
      "connector catalog posture, apps/plugins/skills surfaces, tool-search availability, and safe operator commands. This tool is read-only " +
      "and does not probe MCP resources/prompts, start servers, run commands, read secrets, or mutate config.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("tooling_status", {
      title: "Tooling status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      repeatPolicy: "reuse-until-mutation",
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local tooling/MCP/platform inventory inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/tooling-status-tool" },
    }),
    projectResultForModel: toolingStatusModelProjection,
    execute(): ToolingStatusToolResult {
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      return toolingStatusReceipt({
        workspaceRoot: options.workspaceRoot,
        projectId: options.getProjectId(),
        tools: options.getTools(),
        mcpToolNames: options.getMcpToolNames(),
        mcpServers: options.getMcpServers(),
        mcpNotes: options.getMcpNotes(),
        mcpDiagnostics: options.getMcpDiagnostics(),
        mcpSupervision: options.getMcpSupervision?.() ?? [],
        subagents: options.getSubagents?.() ?? [],
        flags: options.getFlags?.() ?? {},
        ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
      });
    },
  };
}
