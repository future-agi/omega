import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { TaskTreeAdvanceRoute } from "../task-tree-advance-tool.js";
import type {
  TaskTreeContinuationRequest,
  TaskTreeContinuationStarter,
} from "../task-tree-continuation-tool.js";
import type { TaskTreeDirectRunner } from "../task-tree-direct-tool.js";
import type { TaskTreeElasticRunner } from "../task-tree-elastic-tool.js";
import type { TaskTreeNodeArtifactRecorder } from "../task-tree-node-artifacts.js";
import type { TaskTreeReceiptSelector } from "../task-tree-receipts-tool.js";
import type { TaskTreeSocietyDelegate } from "../task-tree-society-tool.js";
import type { TaskTreeStatus } from "../task-tree-status-tool.js";

export const OMEGA_CHAT_TASK_TREE_DRIVE_PROTOCOL = "omega-chat-task-tree-drive/v0" as const;

export type TaskTreeDriveStopReason =
  | "complete"
  | "merge_pending"
  | "background_started"
  | "blocked"
  | "waiting_or_running"
  | "idle"
  | "step_failed"
  | "step_limit";

export interface TaskTreeDriveToolInput extends JsonObject {
  readonly dispatch?: JsonValue;
  readonly receiptId?: JsonValue;
  readonly latest?: JsonValue;
  readonly waitMs?: JsonValue;
  readonly maxSteps?: JsonValue;
  readonly maxLaunches?: JsonValue;
  readonly allowedAgents?: JsonValue;
  readonly route?: JsonValue;
  readonly nodeId?: JsonValue;
  readonly maxMembers?: JsonValue;
  readonly maxConcurrent?: JsonValue;
  readonly depth?: JsonValue;
  readonly roles?: JsonValue;
  readonly parallelTeams?: JsonValue;
}

export interface TaskTreeDriveRequest {
  readonly continuation: TaskTreeContinuationRequest;
  readonly maxSteps: number;
  readonly route: TaskTreeAdvanceRoute;
  readonly selector?: TaskTreeDriveSelector;
  readonly nodeId?: string;
  readonly maxMembers?: number;
  readonly maxConcurrent?: number;
  readonly depth?: number;
  readonly roles?: readonly string[];
  readonly parallelTeams?: readonly string[];
}

export interface TaskTreeDriveSelector {
  readonly receiptId?: string;
  readonly latest?: boolean;
}

export interface TaskTreeDriveStep {
  readonly index: number;
  readonly phase: "background" | "direct" | "elastic" | "society" | "idle";
  readonly route: TaskTreeAdvanceRoute;
  readonly before: TaskTreeStatus;
  readonly result: JsonObject;
  readonly after: TaskTreeStatus;
}

export interface TaskTreeDriveRun {
  readonly request: TaskTreeDriveRequest;
  readonly initialStatus: TaskTreeStatus;
  readonly finalStatus: TaskTreeStatus;
  readonly steps: readonly TaskTreeDriveStep[];
  readonly stopReason: TaskTreeDriveStopReason;
  /** What the nodes found, when the tree was done already before this run and nobody was started. */
  readonly earlierResults?: readonly TaskTreeEarlierResult[];
}

export interface TaskTreeEarlierResult {
  readonly node: { readonly id: string; readonly title: string };
  readonly text: string;
  /** When the node ended (ISO 8601): in a long chat its result can be old. */
  readonly completedAt?: string;
}

export type TaskTreeDriveDispatchResolver = (
  selector: TaskTreeReceiptSelector,
) => JsonObject | undefined;

export interface CreateTaskTreeDriveToolOptions {
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly getTools?: () => readonly ToolDefinition[];
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  readonly start: TaskTreeContinuationStarter;
  readonly runDirect?: TaskTreeDirectRunner;
  readonly runElastic: TaskTreeElasticRunner;
  readonly delegate: TaskTreeSocietyDelegate;
  readonly resolveDispatch?: TaskTreeDriveDispatchResolver;
  readonly recordArtifact?: TaskTreeNodeArtifactRecorder;
  readonly defaultMaxLaunches?: number;
}
