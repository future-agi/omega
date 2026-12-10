import type { JsonObject, JsonValue } from "@omega/core";
import type { ChatOperatorState } from "../operator-state.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_SAFETY_STATUS_TOOL_PROTOCOL = "omega-chat-safety-status-tool/v0" as const;

export interface CreateSafetyStatusToolOptions {
  readonly workspaceRoot: string;
  readonly getOperatorState: () => ChatOperatorState;
  readonly getConfiguredReadRoots?: () => readonly string[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export interface SafetyStatusReceiptInput {
  readonly workspaceRoot: string;
  readonly state: ChatOperatorState;
  readonly configuredReadRoots: readonly string[];
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
}

export interface SafetyStatusToolInput extends JsonObject {}

export type SafetyStatusToolResult = JsonValue;
