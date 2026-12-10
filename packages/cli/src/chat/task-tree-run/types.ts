import type { JsonObject, JsonValue, ModelProvider, ToolDefinition } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { TaskTreeAdvanceRoute } from "../task-tree-advance-tool.js";
import type { TaskTreeContinuationStarter } from "../task-tree-continuation-tool.js";
import type { TaskTreeDispatchStarter } from "../task-tree-dispatch-tool.js";
import type { TaskTreeDirectRunner } from "../task-tree-direct-tool.js";
import type { TaskTreeElasticRunner } from "../task-tree-elastic-tool.js";
import type { TaskTreeNodeArtifactRecorder } from "../task-tree-node-artifacts.js";
import type { TaskTreePlanObserver } from "../task-tree-plan-origin.js";
import type { TaskTreeSocietyDelegate } from "../task-tree-society-tool.js";
import type { TaskTreeDriveRun } from "../task-tree-drive-tool.js";
import type {
  OrganismEntryWorkstreamContract,
  TaskTreePlanningIntent,
} from "../task-tree-planning-intent.js";

export const OMEGA_CHAT_TASK_TREE_RUN_PROTOCOL = "omega-chat-task-tree-run/v0" as const;

export type TaskTreeRunPhase =
  | "single"
  | "dispatch"
  | "drive";

export type TaskTreeRunStopReason =
  | "single_path"
  | "dispatch_background_started"
  | "dispatch_failed"
  | "drive_complete"
  | "drive_merge_pending"
  | "drive_background_started"
  | "drive_waiting_or_running"
  | "drive_blocked"
  | "drive_idle"
  | "drive_step_failed"
  | "drive_step_limit";

export interface TaskTreeRunToolInput extends JsonObject {
  readonly task?: JsonValue;
  readonly environmentSnapshot?: JsonValue;
  readonly complexitySignals?: JsonValue;
  readonly planningIntent?: JsonValue;
  readonly workstreamContract?: JsonValue;
  readonly waitMs?: JsonValue;
  readonly maxLaunches?: JsonValue;
  readonly allowedAgents?: JsonValue;
  readonly maxSteps?: JsonValue;
  readonly route?: JsonValue;
  readonly nodeId?: JsonValue;
  readonly maxMembers?: JsonValue;
  readonly maxConcurrent?: JsonValue;
  readonly depth?: JsonValue;
  readonly roles?: JsonValue;
  readonly parallelTeams?: JsonValue;
}

export interface TaskTreeRunRequest {
  readonly task: string;
  readonly waitMs: number;
  readonly maxSteps: number;
  readonly route: TaskTreeAdvanceRoute;
  readonly maxLaunches: number;
  readonly allowedAgents: ReadonlySet<"researcher" | "coder">;
  readonly environmentSnapshot?: string;
  readonly complexitySignals?: readonly string[];
  readonly planningIntent?: TaskTreePlanningIntent;
  readonly workstreamContract?: OrganismEntryWorkstreamContract;
  readonly nodeId?: string;
  readonly maxMembers?: number;
  readonly maxConcurrent?: number;
  readonly depth?: number;
  readonly roles?: readonly string[];
  readonly parallelTeams?: readonly string[];
}

export interface TaskTreeRun {
  readonly request: TaskTreeRunRequest;
  readonly dispatch: JsonObject;
  readonly drive?: TaskTreeDriveRun;
  readonly phase: TaskTreeRunPhase;
  readonly stopReason: TaskTreeRunStopReason;
}

export interface CreateTaskTreeRunToolOptions {
  readonly provider: ModelProvider;
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly getTools?: () => readonly ToolDefinition[];
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  readonly start: TaskTreeDispatchStarter & TaskTreeContinuationStarter;
  readonly runDirect?: TaskTreeDirectRunner;
  readonly runElastic: TaskTreeElasticRunner;
  readonly delegate: TaskTreeSocietyDelegate;
  readonly recordArtifact?: TaskTreeNodeArtifactRecorder;
  readonly defaultMaxLaunches?: number;
  /** Sees the tree a run dispatches, after planning and before any lane starts (line-mode chat prints it). */
  readonly onPlan?: TaskTreePlanObserver;
  /** The chat's workspace root: a call's `workstreamContract` is kept only when its task is about Omega there. */
  readonly workspaceRoot?: string | undefined;
}
