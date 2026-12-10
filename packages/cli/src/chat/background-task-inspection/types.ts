import type { JsonObject, JsonValue } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";

export const OMEGA_CHAT_BACKGROUND_INSPECTION_PROTOCOL = "omega-chat-background-inspection/v0" as const;

export interface BackgroundTaskInspectionToolInput extends JsonObject {
  readonly id?: JsonValue;
  readonly waitMs?: JsonValue;
}

export interface BackgroundTaskInspectionRequest {
  readonly id?: string;
  readonly waitMs: number;
}

export interface CreateBackgroundTaskInspectionToolOptions {
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  /** Wait only for the selected lane. A detail read must never park behind unrelated work. */
  readonly waitForTask?: (id: string, maxMs: number) => Promise<void>;
}
