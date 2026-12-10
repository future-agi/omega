import type { JsonObject } from "@omega/core";
import { parseTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import { dispatchChatTaskTree } from "../task-tree-dispatch-tool.js";
import { TaskTreeCancelledError } from "../task-tree-tool.js";
import type { TaskTreeDriveStopReason } from "../task-tree-drive-tool.js";
import { driveTaskTreeRunDispatch } from "./drive.js";
import type {
  CreateTaskTreeRunToolOptions,
  TaskTreeRun,
  TaskTreeRunRequest,
  TaskTreeRunStopReason,
} from "./types.js";
import type { ChatBackgroundTask } from "../background-tasks.js";

function numberField(value: JsonObject, key: string): number {
  const raw = value[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

/** Task ids of the lanes a dispatch receipt reports as started. */
function startedTaskIds(dispatch: JsonObject): string[] {
  const started = dispatch.started;
  if (!Array.isArray(started)) return [];
  return started.flatMap((entry) => {
    const taskId = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as JsonObject).taskId : undefined;
    return typeof taskId === "string" && taskId.length > 0 ? [taskId] : [];
  });
}

export async function runTaskTree(input: {
  readonly request: TaskTreeRunRequest;
  readonly getTasks: () => readonly ChatBackgroundTask[] | undefined;
  readonly provider: CreateTaskTreeRunToolOptions["provider"];
  readonly start: CreateTaskTreeRunToolOptions["start"];
  readonly runDirect?: CreateTaskTreeRunToolOptions["runDirect"];
  readonly runElastic: CreateTaskTreeRunToolOptions["runElastic"];
  readonly delegate: CreateTaskTreeRunToolOptions["delegate"];
  readonly waitForRunningTasks?: CreateTaskTreeRunToolOptions["waitForRunningTasks"];
  readonly recordArtifact?: CreateTaskTreeRunToolOptions["recordArtifact"];
  /** The caller's cancel: stops planning, further lane launches, and the wait/drive phase. */
  readonly signal?: AbortSignal;
  readonly onPlan?: CreateTaskTreeRunToolOptions["onPlan"];
  readonly workspaceRoot?: string | undefined;
}): Promise<TaskTreeRun> {
  const dispatch = await dispatchChatTaskTree({
    task: input.request.task,
    provider: input.provider,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    start: input.start,
    maxLaunches: input.request.maxLaunches,
    allowedAgents: input.request.allowedAgents,
    ...(input.request.environmentSnapshot !== undefined ? { environmentSnapshot: input.request.environmentSnapshot } : {}),
    ...(input.request.complexitySignals !== undefined ? { complexitySignals: input.request.complexitySignals } : {}),
    ...(input.request.planningIntent !== undefined ? { planningIntent: input.request.planningIntent } : {}),
    ...(input.request.workstreamContract !== undefined ? { workstreamContract: input.request.workstreamContract } : {}),
    ...(input.onPlan !== undefined ? { onPlan: input.onPlan } : {}),
    ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
  });
  // Lanes that started before the cancel stay background work (/tasks lists them); nothing waits on
  // or drives them from a run the user already stopped — and the stop says which ones they are.
  if (input.signal?.aborted === true) throw new TaskTreeCancelledError("dispatch", startedTaskIds(dispatch));
  const parsed = parseTaskTreeDispatchReceipt(dispatch);
  if (parsed === undefined) {
    return {
      request: input.request,
      dispatch,
      phase: "single",
      stopReason: "single_path",
    };
  }

  const startedCount = numberField(dispatch, "startedCount");
  const failedCount = numberField(dispatch, "failedCount");
  if (startedCount > 0) {
    if (input.request.waitMs > 0 && input.waitForRunningTasks !== undefined) {
      await input.waitForRunningTasks(input.request.waitMs);
      const tasks = input.getTasks() ?? [];
      const drive = await driveTaskTreeRunDispatch({
        request: input.request,
        dispatch: parsed,
        tasks,
        getTasks: input.getTasks,
        start: input.start,
        ...(input.runDirect !== undefined ? { runDirect: input.runDirect } : {}),
        runElastic: input.runElastic,
        delegate: input.delegate,
        ...(input.waitForRunningTasks !== undefined ? { waitForRunningTasks: input.waitForRunningTasks } : {}),
        ...(input.recordArtifact !== undefined ? { recordArtifact: input.recordArtifact } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      return {
        request: input.request,
        dispatch,
        drive,
        phase: "drive",
        stopReason: runStopReasonForDrive(drive.stopReason),
      };
    }
    return {
      request: input.request,
      dispatch,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
    };
  }
  if (failedCount > 0 || dispatch.ok === false) {
    return {
      request: input.request,
      dispatch,
      phase: "dispatch",
      stopReason: "dispatch_failed",
    };
  }

  const tasks = input.getTasks() ?? [];
  const drive = await driveTaskTreeRunDispatch({
    request: input.request,
    dispatch: parsed,
    tasks,
    getTasks: input.getTasks,
    start: input.start,
    ...(input.runDirect !== undefined ? { runDirect: input.runDirect } : {}),
    runElastic: input.runElastic,
    delegate: input.delegate,
    ...(input.waitForRunningTasks !== undefined ? { waitForRunningTasks: input.waitForRunningTasks } : {}),
    ...(input.recordArtifact !== undefined ? { recordArtifact: input.recordArtifact } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
  return {
    request: input.request,
    dispatch,
    drive,
    phase: "drive",
    stopReason: runStopReasonForDrive(drive.stopReason),
  };
}

function runStopReasonForDrive(reason: TaskTreeDriveStopReason): TaskTreeRunStopReason {
  switch (reason) {
    case "complete":
      return "drive_complete";
    case "merge_pending":
      return "drive_merge_pending";
    case "background_started":
      return "drive_background_started";
    case "waiting_or_running":
      return "drive_waiting_or_running";
    case "blocked":
      return "drive_blocked";
    case "idle":
      return "drive_idle";
    case "step_failed":
      return "drive_step_failed";
    case "step_limit":
      return "drive_step_limit";
  }
}
