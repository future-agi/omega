import type { JsonObject, JsonValue } from "@omega/core";
import type {
  ChatBackgroundMergeReceipt,
  ChatBackgroundTask,
} from "../background-tasks.js";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";
import type { ParsedTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import type {
  TaskTreeNodeArtifactRecorder,
  TaskTreeNodeArtifactResult,
} from "../task-tree-node-artifacts.js";

export const OMEGA_CHAT_TASK_SOCIETY_PROTOCOL = "omega-chat-task-society/v0" as const;

export interface TaskTreeSocietyToolInput extends JsonObject {
  readonly dispatch?: JsonValue;
  readonly nodeId?: JsonValue;
  readonly waitMs?: JsonValue;
  readonly depth?: JsonValue;
  readonly roles?: JsonValue;
  readonly parallelTeams?: JsonValue;
}

export interface TaskTreeSocietyRequest {
  readonly dispatch: ParsedTaskTreeDispatchReceipt;
  readonly nodeId?: string;
  readonly waitMs: number;
  readonly depth?: number;
  readonly roles?: readonly string[];
  readonly parallelTeams?: readonly string[];
}

export interface TaskTreeSocietyDelegateInput {
  readonly task: string;
  readonly node: ChatTaskPlanNode;
  readonly depth?: number;
  readonly roles?: readonly string[];
  readonly parallelTeams?: readonly string[];
}

export type TaskTreeSocietyDelegate = (input: TaskTreeSocietyDelegateInput) => Promise<JsonValue> | JsonValue;

export interface CreateTaskTreeSocietyToolOptions {
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly waitForRunningTasks?: (maxMs: number) => Promise<void>;
  readonly delegate: TaskTreeSocietyDelegate;
  readonly recordArtifact?: TaskTreeNodeArtifactRecorder;
}

export interface TaskTreeSocietyEvidence {
  readonly nodeId: string;
  readonly taskId: string;
  readonly status: ChatBackgroundTask["status"];
  readonly agent: string;
  readonly summary?: string;
  readonly artifactId?: string;
  readonly inspectCommand: string;
  readonly mergeCommand?: string;
  readonly mergeRequired?: boolean;
  readonly mergeReviewed?: boolean;
  readonly mergeReceiptId?: string;
  readonly mergeReceiptStatus?: ChatBackgroundMergeReceipt["status"];
  /** True when the lane ran without an isolated worktree and could only propose changes. */
  readonly artifactOnly?: boolean;
  /** Environmental reason a write-scoped lane had no worktree (e.g. `not_git_workspace`). */
  readonly worktreeUnavailableReason?: string;
}

export type TaskTreeSocietyDeferredReason =
  | "tool_budget_exhausted"
  | "node_not_selected"
  | "waiting_on_dependencies"
  | "dependency_failed"
  | "not_society_lane"
  | "node_not_found"
  | "already_done"
  | "already_running"
  | "already_failed"
  | "already_stale"
  | "already_cancelled";

export type { TaskTreeNodeArtifactResult };
