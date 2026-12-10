import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { ChatMcpServerConfig } from "../config.js";
import type { ChatWorkflowTaskTreeRoute } from "../workflow-turn-route.js";
import type { ChatWorkflowRouteOverride } from "../workflow-route-override.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_WORKFLOW_STATUS_TOOL_PROTOCOL = "omega-chat-workflow-status-tool/v0" as const;

export interface WorkflowStatusToolInput extends JsonObject {}

export interface WorkflowStatusRoutingState {
  readonly mode: ChatWorkflowRouteOverride | string;
  readonly override?: ChatWorkflowRouteOverride | string;
  readonly preferredOrganismTaskTreeRoute?: ChatWorkflowTaskTreeRoute | string;
}

export interface CreateWorkflowStatusToolOptions {
  readonly workspaceRoot: string;
  readonly getProjectId: () => string;
  readonly getSessionId: () => string;
  readonly getRoute: () => WorkflowStatusRoutingState;
  readonly getTools: () => readonly ToolDefinition[];
  readonly getMcpServers?: () => readonly ChatMcpServerConfig[];
  readonly getTaskTreeReceiptCount?: () => number;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export type WorkflowStatusToolResult = JsonValue;
