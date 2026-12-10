import type { JsonObject, ToolDefinition } from "@omega/core";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_COMPONENT_STATUS_TOOL_PROTOCOL = "omega-chat-component-status-tool/v0" as const;

export type ComponentStatusToolInput = JsonObject;

export interface CreateComponentStatusToolOptions {
  readonly getTools: () => readonly ToolDefinition[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}
