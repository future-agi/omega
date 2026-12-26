import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { ChatMcpServerConfig } from "../config.js";
import type { ChatWorkflowRouteOverride } from "../workflow-route-override.js";
import type { ChatWorkflowTaskTreeRoute } from "../workflow-turn-route.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_ORGANISM_STATUS_TOOL_PROTOCOL = "omega-chat-organism-status-tool/v0" as const;

export interface OrganismStatusToolInput extends JsonObject {}

export interface OrganismStatusRoutingState {
  readonly mode: ChatWorkflowRouteOverride | string;
  readonly override?: ChatWorkflowRouteOverride | string;
  readonly societyModeOn?: boolean;
  readonly societyAutoMode?: boolean;
  readonly societyElasticMode?: boolean;
  /** Set with `/society-config`. */
  readonly maxAgents?: number;
  readonly memberCopies?: boolean;
  readonly preferredOrganismTaskTreeRoute?: ChatWorkflowTaskTreeRoute | string;
}

export interface OrganismStatusBackgroundTask {
  readonly id?: string;
  readonly task?: string;
  readonly target?: string;
  readonly status?: string;
}

export interface OrganismStatusFlags {
  readonly setupConfigured?: boolean;
  readonly sharedSocietyBrain?: boolean;
  readonly learningEnabled?: boolean;
  readonly rsiEnabled?: boolean;
  readonly flagshipOrgans?: boolean;
  readonly forgeEnabled?: boolean;
  readonly preactionDeny?: boolean;
  readonly fixedSocietyMemberTools?: boolean;
  readonly elasticMemberTools?: boolean;
}

export interface CreateOrganismStatusToolOptions {
  readonly workspaceRoot: string;
  readonly getProjectId: () => string;
  readonly getSessionId: () => string;
  readonly getModel: () => string;
  readonly getProviderId: () => string;
  readonly getTools: () => readonly ToolDefinition[];
  readonly getMcpServers?: () => readonly ChatMcpServerConfig[];
  readonly getRoute: () => OrganismStatusRoutingState;
  readonly getTaskTreeReceiptCount?: () => number;
  readonly getBackgroundTasks?: () => readonly OrganismStatusBackgroundTask[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly getFlags?: () => OrganismStatusFlags;
}

export type OrganismStatusToolResult = JsonValue;
