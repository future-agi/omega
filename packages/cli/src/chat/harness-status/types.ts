import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { ChatRunActivitySnapshot } from "../run-activity-ledger.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";

export const CHAT_HARNESS_STATUS_TOOL_PROTOCOL = "omega-chat-harness-status-tool/v0" as const;

export interface HarnessStatusToolInput extends JsonObject {}

export interface HarnessStatusFlags {
  readonly harnessRuntimeAttached?: boolean;
  readonly durableRuntime?: boolean;
  readonly durableRoot?: string;
}

export interface CreateHarnessStatusToolOptions {
  readonly workspaceRoot: string;
  readonly getProjectId: () => string;
  readonly getSessionId: () => string;
  readonly getTools: () => readonly ToolDefinition[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly getFlags?: () => HarnessStatusFlags;
  /**
   * X-6 (b) — the live per-run tool accumulator this surface observes. Supplying it is what lets the
   * model answer "what are you doing / what just failed" about its OWN run; omitting it keeps the
   * previous receipt shape byte-identical and reports `thisRun.observed: false` so the model is told
   * the truth ("this surface does not report run activity") instead of guessing.
   */
  readonly getRunActivity?: () => ChatRunActivitySnapshot;
}

export type HarnessStatusToolResult = JsonValue;
