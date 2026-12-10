import type { JsonObject, JsonValue } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { TaskTreeSocietyRequest } from "../task-tree-society-tool.js";
import type { TaskTreeNodeArtifactRecorder } from "../task-tree-node-artifacts.js";

export const OMEGA_CHAT_TASK_ELASTIC_PROTOCOL = "omega-chat-task-elastic/v0" as const;

export interface TaskTreeElasticToolInput extends JsonObject {
  readonly dispatch?: JsonValue;
  readonly nodeId?: JsonValue;
  readonly waitMs?: JsonValue;
  readonly maxMembers?: JsonValue;
  readonly maxConcurrent?: JsonValue;
}

export interface TaskTreeElasticRequest extends Omit<TaskTreeSocietyRequest, "depth" | "roles" | "parallelTeams"> {
  readonly maxMembers?: number;
  readonly maxConcurrent?: number;
}

export interface TaskTreeElasticRunInput {
  readonly text: string;
  readonly maxMembers?: number;
  readonly maxConcurrent?: number;
}

export interface TaskTreeElasticRunResult {
  readonly text: string;
  /** Host admission refused before execution; do not invent a failed node artifact. */
  readonly deferredReason?: "tool_budget_exhausted";
  /** Must be explicitly true for a completed node. Missing/false preserves a failed partial artifact. */
  readonly deliverable?: boolean;
  /** True when the answer comes from the runtime's whole-task unit (the elastic turn's `planSubstituted`). */
  readonly planSubstituted?: true;
  /** What became of the answer at the shared brain (the elastic turn's `brainContribution`), when one was given. */
  readonly brainContribution?: { readonly written: boolean; readonly reason?: string };
  readonly usage?: JsonObject;
}

export type TaskTreeElasticRunner = (input: TaskTreeElasticRunInput) => Promise<TaskTreeElasticRunResult> | TaskTreeElasticRunResult;

export interface CreateTaskTreeElasticToolOptions {
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  readonly runElastic: TaskTreeElasticRunner;
  readonly recordArtifact?: TaskTreeNodeArtifactRecorder;
}
