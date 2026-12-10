import type { JsonObject } from "@omega/core";
import { SOCIETY_EXECUTION_DIAGNOSTIC_PROTOCOL } from "../../society/execution-diagnostics.js";
import { societyNodeResultCompleted } from "./completion.js";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";
import { deriveTaskTreeSocietyParallelTeams } from "../task-tree-society-parallel-teams.js";
import {
  missingTaskTreeNodeArtifactRecorderResult,
  type TaskTreeNodeArtifactRecorder,
} from "../task-tree-node-artifacts.js";
import {
  buildTaskTreeSocietyPrompt,
  dependencyBlocker,
  nodeEvidenceBlocker,
  societyLaneForNode,
  taskTreeEvidenceForRoot,
} from "./evidence.js";
import {
  taskTreeSocietyDeferredNode,
  taskTreeSocietyNodeNotFoundReceipt,
  taskTreeSocietyResult,
} from "./receipts.js";
import type {
  TaskTreeSocietyDeferredReason,
  TaskTreeSocietyDelegate,
  TaskTreeSocietyEvidence,
  TaskTreeSocietyRequest,
} from "./types.js";

export async function runTaskTreeSociety(input: {
  readonly request: TaskTreeSocietyRequest;
  readonly tasks: readonly ChatBackgroundTask[];
  readonly delegate: TaskTreeSocietyDelegate;
  readonly recordArtifact?: TaskTreeNodeArtifactRecorder;
}): Promise<JsonObject> {
  const { request } = input;
  const evidence = taskTreeEvidenceForRoot(input.tasks, request.dispatch.task);
  const deferred: JsonObject[] = [];
  const selected = selectReadySocietyNode(request, evidence, deferred);
  if (selected === "node_not_found") {
    return taskTreeSocietyNodeNotFoundReceipt(request);
  }
  if (selected === undefined) {
    return taskTreeSocietyResult({
      request,
      dependencyEvidence: [],
      deferred,
    });
  }

  const dependencyEvidence = selected.dependsOn
    .map((id) => evidence.get(id))
    .filter((entry): entry is TaskTreeSocietyEvidence => entry !== undefined);
  const derivedParallelTeams = deriveTaskTreeSocietyParallelTeams({
    dispatch: request.dispatch,
    node: selected,
    ...(request.parallelTeams !== undefined ? { explicitParallelTeams: request.parallelTeams } : {}),
  });
  const effectiveRequest = derivedParallelTeams !== undefined
    ? { ...request, parallelTeams: derivedParallelTeams }
    : request;
  const delegateTask = buildTaskTreeSocietyPrompt({
    rootTask: effectiveRequest.dispatch.task,
    node: selected,
    dependencies: dependencyEvidence,
    ...(effectiveRequest.dispatch.planningContext !== undefined ? { planningContext: effectiveRequest.dispatch.planningContext } : {}),
  });
  const delegateResult = await input.delegate({
    task: delegateTask,
    node: selected,
    ...(effectiveRequest.depth !== undefined ? { depth: effectiveRequest.depth } : {}),
    ...(effectiveRequest.roles !== undefined ? { roles: effectiveRequest.roles } : {}),
    ...(effectiveRequest.parallelTeams !== undefined ? { parallelTeams: effectiveRequest.parallelTeams } : {}),
  });
  const nodeArtifact = input.recordArtifact !== undefined
    ? await input.recordArtifact({
        source: "task_tree_society",
        rootTask: request.dispatch.task,
        node: selected,
        prompt: delegateTask,
        result: delegateResult,
        status: societyNodeResultCompleted(delegateResult) ? "done" : "failed",
        ...(!societyNodeResultCompleted(delegateResult) ? { error: "node_result_not_deliverable" } : {}),
      })
    : missingTaskTreeNodeArtifactRecorderResult();

  // Persist diagnostic custody in the artifact without changing the parent model's ordinary tool context.
  let visibleDelegateResult = delegateResult;
  if (delegateResult !== null && typeof delegateResult === "object" && !Array.isArray(delegateResult)) {
    const execution = delegateResult.execution;
    if (execution !== null && typeof execution === "object" && !Array.isArray(execution)
      && execution.protocol === SOCIETY_EXECUTION_DIAGNOSTIC_PROTOCOL) {
      const { execution: _execution, ...rest } = delegateResult;
      visibleDelegateResult = rest;
    }
  }

  return taskTreeSocietyResult({
    request: effectiveRequest,
    node: selected,
    delegateTask,
    delegateResult: visibleDelegateResult,
    ...(nodeArtifact !== undefined ? { nodeArtifact } : {}),
    dependencyEvidence,
    deferred,
  });
}

function selectReadySocietyNode(
  request: TaskTreeSocietyRequest,
  evidence: ReadonlyMap<string, TaskTreeSocietyEvidence>,
  deferred: JsonObject[],
): ChatTaskPlanNode | undefined | "node_not_found" {
  let sawRequestedNode = request.nodeId === undefined;
  for (const node of request.dispatch.nodes) {
    if (request.nodeId !== undefined && node.id !== request.nodeId) {
      deferred.push(taskTreeSocietyDeferredNode(node, "node_not_selected"));
      continue;
    }
    sawRequestedNode = true;
    const reason = societyNodeDeferredReason(node, evidence);
    if (reason !== undefined) {
      deferred.push(taskTreeSocietyDeferredNode(node, reason));
      continue;
    }
    return node;
  }
  return sawRequestedNode ? undefined : "node_not_found";
}

function societyNodeDeferredReason(
  node: ChatTaskPlanNode,
  evidence: ReadonlyMap<string, TaskTreeSocietyEvidence>,
): TaskTreeSocietyDeferredReason | undefined {
  const nodeReason = nodeEvidenceBlocker(node, evidence);
  if (nodeReason !== undefined) {
    return nodeReason;
  }
  if (!societyLaneForNode(node)) {
    return "not_society_lane";
  }
  return dependencyBlocker(node, evidence);
}
