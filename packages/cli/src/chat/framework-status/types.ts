import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_FRAMEWORK_STATUS_TOOL_PROTOCOL = "omega-chat-framework-status-tool/v0" as const;

export interface FrameworkStatusToolInput extends JsonObject {}

export interface FrameworkStatusFlags {
  readonly learningEnabled?: boolean;
  readonly rsiEnabled?: boolean;
  readonly flagshipOrgans?: boolean;
  readonly forgeEnabled?: boolean;
  readonly preactionDeny?: boolean;
  readonly whyAvailable?: boolean;
}

export interface CreateFrameworkStatusToolOptions {
  readonly workspaceRoot: string;
  readonly getProjectId: () => string;
  readonly getSessionId: () => string;
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  readonly getTools: () => readonly ToolDefinition[];
  readonly getLastRunId?: () => string | undefined;
  readonly getLastTraceEvents?: () => number;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly getFlags?: () => FrameworkStatusFlags;
}

export type FrameworkStatusToolResult = JsonValue;
