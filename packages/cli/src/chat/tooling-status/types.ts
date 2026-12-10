import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { ChatMcpServerConfig } from "../config.js";
import type { ChatMcpBridgeDiagnostic } from "../mcp-bridge.js";
import type { McpBreakerVerdict } from "../mcp-supervisor.js";
import type { ChatSubAgentStatusDescriptor } from "../status-formatters.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_TOOLING_STATUS_TOOL_PROTOCOL = "omega-chat-tooling-status-tool/v0" as const;

export interface ToolingStatusToolInput extends JsonObject {}

export interface ToolingStatusFlags {
  readonly learningEnabled?: boolean;
  readonly rsiEnabled?: boolean;
  readonly forgeEnabled?: boolean;
  readonly flagshipOrgans?: boolean;
  readonly whyAvailable?: boolean;
}

export interface CreateToolingStatusToolOptions {
  readonly workspaceRoot: string;
  readonly getProjectId: () => string;
  readonly getTools: () => readonly ToolDefinition[];
  readonly getMcpToolNames: () => ReadonlySet<string>;
  readonly getMcpServers: () => readonly ChatMcpServerConfig[];
  readonly getMcpNotes: () => readonly string[];
  readonly getMcpDiagnostics: () => readonly ChatMcpBridgeDiagnostic[];
  /** W3-03 — the per-server circuit-breaker verdicts the model reads to stop retry loops. */
  readonly getMcpSupervision?: () => readonly McpBreakerVerdict[];
  readonly getSubagents?: () => readonly ChatSubAgentStatusDescriptor[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly getFlags?: () => ToolingStatusFlags;
}

export type ToolingStatusToolResult = JsonValue;
