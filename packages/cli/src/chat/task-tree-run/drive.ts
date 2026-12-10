import type { ChatBackgroundTask } from "../background-tasks.js";
import type { ParsedTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import {
  driveTaskTree,
  type TaskTreeDriveRun,
  type TaskTreeDriveStep,
} from "../task-tree-drive-tool.js";
import type {
  CreateTaskTreeRunToolOptions,
  TaskTreeRunRequest,
} from "./types.js";

export async function driveTaskTreeRunDispatch(input: {
  readonly request: TaskTreeRunRequest;
  readonly dispatch: ParsedTaskTreeDispatchReceipt;
  readonly tasks: readonly ChatBackgroundTask[];
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly start: CreateTaskTreeRunToolOptions["start"];
  readonly runDirect?: CreateTaskTreeRunToolOptions["runDirect"];
  readonly runElastic: CreateTaskTreeRunToolOptions["runElastic"];
  readonly delegate: CreateTaskTreeRunToolOptions["delegate"];
  readonly waitForRunningTasks?: CreateTaskTreeRunToolOptions["waitForRunningTasks"];
  readonly recordArtifact?: CreateTaskTreeRunToolOptions["recordArtifact"];
  /** The caller's stop, checked by every drive pass at its step boundaries. */
  readonly signal?: AbortSignal;
}): Promise<TaskTreeDriveRun> {
  let remainingSteps = input.request.maxSteps;
  let tasks = input.tasks;
  let combined: TaskTreeDriveRun | undefined;

  while (remainingSteps > 0) {
    const pass = await driveTaskTreeRunDispatchPass({
      ...input,
      tasks,
      maxSteps: remainingSteps,
    });
    combined = combined === undefined ? pass : combineDriveRuns(combined, pass);
    remainingSteps -= pass.steps.length;

    if (
      combined.stopReason !== "background_started" ||
      input.request.waitMs <= 0 ||
      input.waitForRunningTasks === undefined ||
      remainingSteps <= 0
    ) {
      return combined;
    }

    await input.waitForRunningTasks(input.request.waitMs);
    tasks = input.getTasks() ?? tasks;
  }

  return combined ?? await driveTaskTreeRunDispatchPass({
    ...input,
    tasks,
    maxSteps: input.request.maxSteps,
  });
}

async function driveTaskTreeRunDispatchPass(input: {
  readonly request: TaskTreeRunRequest;
  readonly dispatch: ParsedTaskTreeDispatchReceipt;
  readonly tasks: readonly ChatBackgroundTask[];
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly start: CreateTaskTreeRunToolOptions["start"];
  readonly runDirect?: CreateTaskTreeRunToolOptions["runDirect"];
  readonly runElastic: CreateTaskTreeRunToolOptions["runElastic"];
  readonly delegate: CreateTaskTreeRunToolOptions["delegate"];
  readonly recordArtifact?: CreateTaskTreeRunToolOptions["recordArtifact"];
  readonly maxSteps: number;
  readonly signal?: AbortSignal;
}): Promise<TaskTreeDriveRun> {
  return await driveTaskTree({
    request: {
      continuation: {
        dispatch: input.dispatch,
        waitMs: 0,
        limits: {
          maxLaunches: input.request.maxLaunches,
          allowedAgents: input.request.allowedAgents,
        },
      },
      maxSteps: input.maxSteps,
      route: input.request.route,
      ...(input.request.nodeId !== undefined ? { nodeId: input.request.nodeId } : {}),
      ...(input.request.maxMembers !== undefined ? { maxMembers: input.request.maxMembers } : {}),
      ...(input.request.maxConcurrent !== undefined ? { maxConcurrent: input.request.maxConcurrent } : {}),
      ...(input.request.depth !== undefined ? { depth: input.request.depth } : {}),
      ...(input.request.roles !== undefined ? { roles: input.request.roles } : {}),
      ...(input.request.parallelTeams !== undefined ? { parallelTeams: input.request.parallelTeams } : {}),
    },
    tasks: input.tasks,
    getTasks: input.getTasks,
    start: input.start,
    ...(input.runDirect !== undefined ? { runDirect: input.runDirect } : {}),
    runElastic: input.runElastic,
    delegate: input.delegate,
    ...(input.recordArtifact !== undefined ? { recordArtifact: input.recordArtifact } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
}

function combineDriveRuns(first: TaskTreeDriveRun, next: TaskTreeDriveRun): TaskTreeDriveRun {
  return {
    request: first.request,
    initialStatus: first.initialStatus,
    finalStatus: next.finalStatus,
    steps: renumberSteps([...first.steps, ...next.steps]),
    stopReason: next.stopReason,
  };
}

function renumberSteps(steps: readonly TaskTreeDriveStep[]): readonly TaskTreeDriveStep[] {
  return steps.map((step, index) => ({
    ...step,
    index: index + 1,
  }));
}
