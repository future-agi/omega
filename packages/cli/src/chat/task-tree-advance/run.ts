import type { JsonObject } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import { continueTaskTreeDispatch } from "../task-tree-continuation-tool.js";
import {
  runTaskTreeDirect,
  taskTreeDirectRunnerUnavailableReceipt,
} from "../task-tree-direct-tool.js";
import { runTaskTreeElastic } from "../task-tree-elastic-tool.js";
import {
  selectTaskTreeSocietyParallelTeamNode,
  type TaskTreeSocietyParallelTeamSelection,
} from "../task-tree-society-parallel-teams.js";
import { runTaskTreeSociety } from "../task-tree-society-tool.js";
import { inspectTaskTreeStatus } from "../task-tree-status-tool.js";
import { prepareTaskTreeRetry } from "../task-tree-retry.js";
import {
  taskTreeAdvanceResult,
} from "./receipts.js";
import type {
  CreateTaskTreeAdvanceToolOptions,
  TaskTreeAdvanceRequest,
} from "./types.js";

function numberField(value: JsonObject, key: string): number {
  const raw = value[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

function didBackgroundStepRun(result: JsonObject): boolean {
  return numberField(result, "startedCount") > 0 || numberField(result, "failedCount") > 0;
}

interface AdvanceInput {
  readonly request: TaskTreeAdvanceRequest;
  readonly tasks: readonly ChatBackgroundTask[];
  readonly start: CreateTaskTreeAdvanceToolOptions["start"];
  readonly runDirect?: CreateTaskTreeAdvanceToolOptions["runDirect"];
  readonly runElastic: CreateTaskTreeAdvanceToolOptions["runElastic"];
  readonly delegate: CreateTaskTreeAdvanceToolOptions["delegate"];
  readonly recordArtifact?: CreateTaskTreeAdvanceToolOptions["recordArtifact"];
}

export async function advanceTaskTree(input: AdvanceInput): Promise<JsonObject> {
  if (input.request.retryTaskId === undefined) return advanceTaskTreeStep(input);
  const prepared = prepareTaskTreeRetry(input.request, input.tasks);
  if (!prepared.ok) return taskTreeAdvanceResult({ request: input.request, phase: "idle", route: input.request.route, result: prepared.result });
  try {
    const result = await advanceTaskTreeStep({ ...input, request: prepared.request, tasks: prepared.tasks,
      ...(prepared.request.route === "background" ? {
        start: (spec) => input.start({ ...spec, retryOfTaskId: input.request.retryTaskId! }),
      } : {}),
    });
    return { ...result, retry: prepared.retry };
  } finally { prepared.release(); }
}

async function advanceTaskTreeStep(input: AdvanceInput): Promise<JsonObject> {
  const background = await continueTaskTreeDispatch({
    request: input.request.continuation,
    tasks: input.tasks,
    start: input.start,
  });

  if (input.request.route === "background" || didBackgroundStepRun(background)) {
    return taskTreeAdvanceResult({
      request: input.request,
      phase: didBackgroundStepRun(background) ? "background" : "idle",
      route: input.request.route,
      result: background,
    });
  }

  // A ready DIRECT node must go to the direct runner regardless of the requested route: the
  // society/elastic runners refuse direct coordinator nodes by contract (their receipts say
  // "Do not route direct coordinator nodes through run_task_tree_elastic or run_task_tree_society"),
  // so a society-routed tree whose planner added a direct coordinate node would otherwise dead-end
  // in drive_step_failed with the node still ready.
  const directSelected = input.request.route === "direct" ||
    hasReadyDirectNode(input.request, input.tasks);
  if (directSelected && input.runDirect === undefined) {
    const directUnavailable = taskTreeDirectRunnerUnavailableReceipt({
      dispatch: input.request.continuation.dispatch,
      waitMs: 0,
      ...(input.request.nodeId !== undefined ? { nodeId: input.request.nodeId } : {}),
    });
    return taskTreeAdvanceResult({
      request: input.request,
      phase: "idle",
      route: input.request.route,
      result: directUnavailable,
    });
  }

  if (directSelected && input.runDirect !== undefined) {
    const direct = await runTaskTreeDirect({
      request: {
        dispatch: input.request.continuation.dispatch,
        waitMs: 0,
        ...(input.request.nodeId !== undefined ? { nodeId: input.request.nodeId } : {}),
      },
      tasks: input.tasks,
      runDirect: input.runDirect,
      ...(input.recordArtifact !== undefined ? { recordArtifact: input.recordArtifact } : {}),
    });
    return taskTreeAdvanceResult({
      request: input.request,
      phase: direct.executes === true ? "direct" : "idle",
      route: input.request.route,
      result: direct,
    });
  }

  const autoSocietySelection = autoSocietyParallelTeamSelection(input.request, input.tasks);
  if (input.request.route === "society" || autoSocietySelection !== undefined) {
    const nodeId = input.request.route === "society"
      ? input.request.nodeId
      : autoSocietySelection?.node.id;
    const parallelTeams = input.request.parallelTeams ?? autoSocietySelection?.parallelTeams;
    const society = await runTaskTreeSociety({
      request: {
        dispatch: input.request.continuation.dispatch,
        waitMs: 0,
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(input.request.depth !== undefined ? { depth: input.request.depth } : {}),
        ...(input.request.roles !== undefined ? { roles: input.request.roles } : {}),
        ...(parallelTeams !== undefined ? { parallelTeams } : {}),
      },
      tasks: input.tasks,
      delegate: input.delegate,
      ...(input.recordArtifact !== undefined ? { recordArtifact: input.recordArtifact } : {}),
    });
    return taskTreeAdvanceResult({
      request: input.request,
      phase: society.executes === true ? "society" : "idle",
      route: input.request.route,
      result: society,
    });
  }

  const elastic = await runTaskTreeElastic({
    request: {
      dispatch: input.request.continuation.dispatch,
      waitMs: 0,
      ...(input.request.nodeId !== undefined ? { nodeId: input.request.nodeId } : {}),
      ...(input.request.maxMembers !== undefined ? { maxMembers: input.request.maxMembers } : {}),
      ...(input.request.maxConcurrent !== undefined ? { maxConcurrent: input.request.maxConcurrent } : {}),
    },
    tasks: input.tasks,
    runElastic: input.runElastic,
    ...(input.recordArtifact !== undefined ? { recordArtifact: input.recordArtifact } : {}),
  });
  return taskTreeAdvanceResult({
    request: input.request,
    phase: elastic.executes === true ? "elastic" : "idle",
    route: input.request.route,
    result: elastic,
  });
}

function hasReadyDirectNode(
  request: TaskTreeAdvanceRequest,
  tasks: readonly ChatBackgroundTask[],
): boolean {
  const status = inspectTaskTreeStatus({
    dispatch: request.continuation.dispatch,
    tasks,
  });
  return status.readyDirectNodes.some((node) => request.nodeId === undefined || node.id === request.nodeId);
}

function autoSocietyParallelTeamSelection(
  request: TaskTreeAdvanceRequest,
  tasks: readonly ChatBackgroundTask[],
): TaskTreeSocietyParallelTeamSelection | undefined {
  if (request.route !== "auto") {
    return undefined;
  }
  const status = inspectTaskTreeStatus({
    dispatch: request.continuation.dispatch,
    tasks,
  });
  const readyNodeIds = status.readySocietyNodes
    .filter((node) => request.nodeId === undefined || node.id === request.nodeId)
    .map((node) => node.id);
  if (readyNodeIds.length === 0) {
    return undefined;
  }
  return selectTaskTreeSocietyParallelTeamNode({
    dispatch: request.continuation.dispatch,
    readyNodeIds,
    ...(request.parallelTeams !== undefined ? { explicitParallelTeams: request.parallelTeams } : {}),
  });
}
