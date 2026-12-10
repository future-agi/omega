import type { TaskTreeNodeArtifactResult } from "./types.js";

export function missingTaskTreeNodeArtifactRecorderResult(): TaskTreeNodeArtifactResult {
  return {
    ok: false,
    reason: "artifact_recorder_not_attached",
  };
}

export function taskTreeNodeArtifactPersisted(
  artifact: TaskTreeNodeArtifactResult | undefined,
): boolean {
  return artifact?.ok === true;
}

export function taskTreeNodeArtifactCompleted(
  artifact: TaskTreeNodeArtifactResult | undefined,
): boolean {
  return taskTreeNodeArtifactPersisted(artifact) && artifact?.status !== "failed";
}

export function taskTreeNodeArtifactFailureAction(
  artifact: TaskTreeNodeArtifactResult | undefined,
): string | undefined {
  if (artifact?.status === "failed") {
    return `Task-tree node did not complete (${artifact.reason ?? "node_execution_failed"}); inspect ${artifact.inspectCommand ?? "the node receipt"}. Dependent nodes remain blocked.`;
  }
  if (artifact === undefined || artifact.ok === true) {
    return undefined;
  }
  const reason = artifact.reason ?? "artifact_record_failed";
  return `Task-tree node artifact was not recorded (${reason}); retry after durable task-tree artifact recording is available.`;
}
