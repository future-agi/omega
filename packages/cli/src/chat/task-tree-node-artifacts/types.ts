import type { JsonValue } from "@omega/core";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";

export type TaskTreeNodeArtifactSource = "task_tree_society" | "task_tree_elastic" | "task_tree_direct";

export interface TaskTreeNodeArtifactInput {
  readonly source: TaskTreeNodeArtifactSource;
  readonly rootTask: string;
  readonly node: ChatTaskPlanNode;
  readonly prompt: string;
  readonly result: JsonValue;
  /** Host execution outcome. Persisting an artifact does not establish successful completion. */
  readonly status?: "done" | "failed";
  readonly error?: string;
}

export interface TaskTreeNodeArtifactResult {
  readonly ok: boolean;
  readonly taskId?: string;
  readonly artifactId?: string;
  readonly inspectCommand?: string;
  readonly reason?: string;
  readonly status?: "done" | "failed";
}

export type TaskTreeNodeArtifactRecorder = (
  input: TaskTreeNodeArtifactInput,
) => Promise<TaskTreeNodeArtifactResult> | TaskTreeNodeArtifactResult;
