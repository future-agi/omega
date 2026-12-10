import { withBuiltInToolIdentity, type ToolDefinition } from "@omega/core";
import { organismStatusReceipt } from "./receipts.js";
import { organismStatusModelProjection } from "../status-tool-model-projection.js";
import type {
  CreateOrganismStatusToolOptions,
  OrganismStatusToolInput,
  OrganismStatusToolResult,
} from "./types.js";

export function createOrganismStatusTool(
  options: CreateOrganismStatusToolOptions,
): ToolDefinition<OrganismStatusToolInput, OrganismStatusToolResult> {
  return {
    name: "organism_status",
    description:
      "Passively inspect full Omega organism integration posture across task-tree orchestration, " +
      "background/society/direct lanes, memory, tooling/MCP, framework organs, realtime, safety, " +
      "components, browser-driver readiness, connector catalog posture, compact organism evidence, and latest workflow evidence. This tool is read-only and does not start model turns, " +
      "run task trees, launch society/background work, mutate routes, read files, or write memory.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("organism_status", {
      title: "Organism status",
      readOnly: true,
      destructive: false,
      idempotent: true,
      repeatPolicy: "reuse-until-mutation",
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Passive local full-organism integration posture inspection." },
      provenance: { kind: "local", source: "@omega/cli/chat/organism-status-tool" },
    }),
    projectResultForModel: organismStatusModelProjection,
    execute(): OrganismStatusToolResult {
      const lastWorkflowReceipt = options.getLastWorkflowReceipt?.();
      return organismStatusReceipt({
        workspaceRoot: options.workspaceRoot,
        projectId: options.getProjectId(),
        sessionId: options.getSessionId(),
        model: options.getModel(),
        providerId: options.getProviderId(),
        tools: options.getTools(),
        mcpServers: options.getMcpServers?.() ?? [],
        route: options.getRoute(),
        taskTreeReceiptCount: options.getTaskTreeReceiptCount?.() ?? 0,
        backgroundTasks: options.getBackgroundTasks?.() ?? [],
        ...(lastWorkflowReceipt !== undefined ? { lastWorkflowReceipt } : {}),
        flags: options.getFlags?.() ?? {},
      });
    },
  };
}
