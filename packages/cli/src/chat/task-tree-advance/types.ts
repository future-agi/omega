import type { JsonObject, JsonValue } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { TaskTreeContinuationRequest, TaskTreeContinuationStarter } from "../task-tree-continuation-tool.js";
import type { TaskTreeDirectRunner } from "../task-tree-direct-tool.js";
import type { TaskTreeElasticRunner } from "../task-tree-elastic-tool.js";
import type { TaskTreeNodeArtifactRecorder } from "../task-tree-node-artifacts.js";
import type { TaskTreeReceiptSelector } from "../task-tree-receipts-tool.js";
import type { TaskTreeSocietyDelegate } from "../task-tree-society-tool.js";

export const OMEGA_CHAT_TASK_ADVANCE_PROTOCOL = "omega-chat-task-advance/v0" as const;

export type TaskTreeAdvanceRoute = "auto" | "background" | "direct" | "elastic" | "society";
export const DEFAULT_TASK_TREE_ADVANCE_ROUTE: TaskTreeAdvanceRoute = "elastic";

export interface TaskTreeAdvanceToolInput extends JsonObject {
  readonly dispatch?: JsonValue;
  readonly receiptId?: JsonValue;
  readonly latest?: JsonValue;
  readonly waitMs?: JsonValue;
  readonly maxLaunches?: JsonValue;
  readonly allowedAgents?: JsonValue;
  readonly route?: JsonValue;
  readonly nodeId?: JsonValue;
  readonly retryTaskId?: JsonValue;
  readonly maxMembers?: JsonValue;
  readonly maxConcurrent?: JsonValue;
  readonly depth?: JsonValue;
  readonly roles?: JsonValue;
  readonly parallelTeams?: JsonValue;
}

export interface TaskTreeAdvanceRequest {
  readonly continuation: TaskTreeContinuationRequest;
  readonly route: TaskTreeAdvanceRoute;
  readonly nodeId?: string;
  readonly retryTaskId?: string;
  readonly maxMembers?: number;
  readonly maxConcurrent?: number;
  readonly depth?: number;
  readonly roles?: readonly string[];
  readonly parallelTeams?: readonly string[];
}

export type TaskTreeAdvanceDispatchResolver = (
  selector: TaskTreeReceiptSelector,
) => JsonObject | undefined;

export interface CreateTaskTreeAdvanceToolOptions {
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  readonly start: TaskTreeContinuationStarter;
  readonly runDirect?: TaskTreeDirectRunner;
  readonly runElastic: TaskTreeElasticRunner;
  readonly delegate: TaskTreeSocietyDelegate;
  readonly resolveDispatch?: TaskTreeAdvanceDispatchResolver;
  readonly recordArtifact?: TaskTreeNodeArtifactRecorder;
  readonly defaultMaxLaunches?: number;
}
