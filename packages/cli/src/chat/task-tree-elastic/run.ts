import type { JsonObject } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { ChatTaskPlanNode } from "../task-tree-tool.js";
import {
  buildTaskTreeSocietyPrompt,
  dependencyBlocker,
  nodeEvidenceBlocker,
  societyLaneForNode,
  taskTreeEvidenceForRoot,
} from "../task-tree-society/evidence.js";
import {
  missingTaskTreeNodeArtifactRecorderResult,
  type TaskTreeNodeArtifactRecorder,
} from "../task-tree-node-artifacts.js";
import type { TaskTreeSocietyEvidence } from "../task-tree-society-tool.js";
import { societyNodeResultCompleted } from "../task-tree-society/completion.js";
import { taskTreeSocietyDeferredNode } from "../task-tree-society/receipts.js";
import {
  taskTreeElasticNodeNotFoundReceipt,
  taskTreeElasticResult,
} from "./receipts.js";
import type {
  TaskTreeElasticRequest,
  TaskTreeElasticRunner,
} from "./types.js";

export async function runTaskTreeElastic(input: {
  readonly request: TaskTreeElasticRequest;
  readonly tasks: readonly ChatBackgroundTask[];
  readonly runElastic: TaskTreeElasticRunner;
  readonly recordArtifact?: TaskTreeNodeArtifactRecorder;
}): Promise<JsonObject> {
  const { request } = input;
  const evidence = taskTreeEvidenceForRoot(input.tasks, request.dispatch.task);
  const deferred: JsonObject[] = [];
  const selected = selectReadyElasticNode(request, evidence, deferred);
  if (selected === "node_not_found") {
    return taskTreeElasticNodeNotFoundReceipt(request);
  }
  if (selected === undefined) {
    return taskTreeElasticResult({
      request,
      dependencyEvidence: [],
      deferred,
    });
  }

  const dependencyEvidence = selected.dependsOn
    .map((id) => evidence.get(id))
    .filter((entry): entry is TaskTreeSocietyEvidence => entry !== undefined);
  const elasticTask = buildTaskTreeSocietyPrompt({
    rootTask: request.dispatch.task,
    node: selected,
    dependencies: dependencyEvidence,
    ...(request.dispatch.planningContext !== undefined ? { planningContext: request.dispatch.planningContext } : {}),
  });
  const elasticResult = await input.runElastic({
    text: elasticTask,
    ...(request.maxMembers !== undefined ? { maxMembers: request.maxMembers } : {}),
    ...(request.maxConcurrent !== undefined ? { maxConcurrent: request.maxConcurrent } : {}),
  });
  if (elasticResult.deferredReason !== undefined) {
    return taskTreeElasticResult({ request, node: selected, dependencyEvidence,
      deferred: [...deferred, taskTreeSocietyDeferredNode(selected, elasticResult.deferredReason)],
      deferredReason: elasticResult.deferredReason });
  }
  const nodeArtifact = input.recordArtifact !== undefined
    ? await input.recordArtifact({
        source: "task_tree_elastic",
        rootTask: request.dispatch.task,
        node: selected,
        prompt: elasticTask,
        result: elasticResult as unknown as JsonObject,
        status: societyNodeResultCompleted(elasticResult as unknown as JsonObject) ? "done" : "failed",
        ...(!societyNodeResultCompleted(elasticResult as unknown as JsonObject)
          ? { error: "node_result_not_deliverable" } : {}),
      })
    : missingTaskTreeNodeArtifactRecorderResult();

  return taskTreeElasticResult({
    request,
    node: selected,
    elasticTask,
    elasticResult,
    ...(nodeArtifact !== undefined ? { nodeArtifact } : {}),
    dependencyEvidence,
    deferred,
  });
}

function selectReadyElasticNode(
  request: TaskTreeElasticRequest,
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
    const nodeReason = nodeEvidenceBlocker(node, evidence);
    if (nodeReason !== undefined) {
      deferred.push(taskTreeSocietyDeferredNode(node, nodeReason));
      continue;
    }
    if (!societyLaneForNode(node)) {
      deferred.push(taskTreeSocietyDeferredNode(node, "not_society_lane"));
      continue;
    }
    const dependencyReason = dependencyBlocker(node, evidence);
    if (dependencyReason !== undefined) {
      deferred.push(taskTreeSocietyDeferredNode(node, dependencyReason));
      continue;
    }
    return node;
  }
  return sawRequestedNode ? undefined : "node_not_found";
}
