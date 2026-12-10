import type { JsonObject, JsonValue } from "@omega/core";
import type { ChatSessionRealtimeAttachment } from "../session-controls.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_REALTIME_STATUS_TOOL_PROTOCOL = "omega-chat-realtime-status-tool/v0" as const;

export interface CreateRealtimeStatusToolOptions {
  readonly workspaceRoot: string;
  readonly getProjectId: () => string;
  readonly getSessionId: () => string;
  readonly getAgentId: () => string;
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  readonly getAttachment: () => ChatSessionRealtimeAttachment | undefined;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
}

export interface RealtimeStatusToolInput extends JsonObject {
  readonly sessionId?: JsonValue;
  readonly serverUrl?: JsonValue;
}

export type RealtimeStatusToolResult = JsonValue;
