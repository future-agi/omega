import type { JsonObject, JsonValue } from "@omega/core";
import { parseTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import { selectTaskTreeReceipt } from "../task-tree-receipts-tool.js";
import { inspectTaskTreeStatus, type TaskTreeStatus } from "../task-tree-status-tool.js";
import { writeOut } from "../utils.js";
import { formatNoTaskTreeReceipt, formatTaskTreeOperatorRunReceipt } from "../task-tree-surface/format.js";
import type {
  TaskTreeOperatorDriveReceipt,
  TaskTreeOperatorRunRoute,
  TaskTreeSlashCommandInput,
} from "../task-tree-surface/types.js";
import {
  OMEGA_CHAT_TASK_TREE_UNTIL_DONE_PROTOCOL,
  TASK_TREE_UNTIL_DONE_DEFAULT_BUDGET_MS,
  TASK_TREE_UNTIL_DONE_DEFAULT_MAX_STEPS,
  TASK_TREE_UNTIL_DONE_DEFAULT_POLL_MS,
  TASK_TREE_UNTIL_DONE_HEARTBEAT_MS,
  TASK_TREE_UNTIL_DONE_MAX_BUDGET_MS,
  TASK_TREE_UNTIL_DONE_MAX_POLL_MS,
  TASK_TREE_UNTIL_DONE_MAX_STEPS,
  driveTaskTreeUntilDone,
  formatDuration,
  formatTaskTreeUntilDoneEvent,
  formatTaskTreeUntilDoneHeader,
  taskTreeStateLines,
  taskTreeUntilDoneOutcome,
  type TaskTreeUntilDoneEvent,
  type TaskTreeUntilDoneLimits,
  type TaskTreeUntilDoneStepResult,
  type TaskTreeUntilDoneStopReason,
} from "./until-done.js";

/** `/task-tree run <task> --until-done` or `/task-tree drive [id] --until-done`, as parsed. */
export interface TaskTreeUntilDoneCommandRequest {
  readonly mode: "run" | "drive";
  readonly route: TaskTreeOperatorRunRoute;
  readonly json: boolean;
  readonly task?: string;
  readonly receiptId?: string;
  readonly budgetMs?: number;
  readonly maxSteps?: number;
  readonly waitMs?: number;
  readonly maxLaunches?: number;
}

export function taskTreeUntilDoneLimits(request: Pick<TaskTreeUntilDoneCommandRequest, "budgetMs" | "maxSteps" | "waitMs">): TaskTreeUntilDoneLimits {
  return {
    budgetMs: Math.min(request.budgetMs ?? TASK_TREE_UNTIL_DONE_DEFAULT_BUDGET_MS, TASK_TREE_UNTIL_DONE_MAX_BUDGET_MS),
    maxSteps: Math.min(request.maxSteps ?? TASK_TREE_UNTIL_DONE_DEFAULT_MAX_STEPS, TASK_TREE_UNTIL_DONE_MAX_STEPS),
    pollMs: Math.min(request.waitMs ?? TASK_TREE_UNTIL_DONE_DEFAULT_POLL_MS, TASK_TREE_UNTIL_DONE_MAX_POLL_MS),
  };
}

/**
 * Which stored tree a command's lines describe: the one it ran (its persisted receipt id) or the one it drove
 * (`--receipt-id`, else the latest, as the drive itself selects). Never a fallback to another tree.
 */
export type TaskTreeReceiptTarget = { readonly id: string } | { readonly latest: true };

/** The live state of one stored tree: its receipt read against the session's background lanes. */
export function taskTreeStatusForReceipt(
  input: Pick<TaskTreeSlashCommandInput, "getReceipts" | "getBackgroundTasks">,
  target: TaskTreeReceiptTarget,
): TaskTreeStatus | undefined {
  const selected = selectTaskTreeReceipt(input.getReceipts(), target);
  const dispatch = selected !== undefined ? parseTaskTreeDispatchReceipt(selected.receipt) : undefined;
  return dispatch !== undefined ? inspectTaskTreeStatus({ dispatch, tasks: input.getBackgroundTasks() }) : undefined;
}

/**
 * What a run that saved no tree suggests when none of its lanes started: the planner chose a single path, the run
 * failed, or you stopped it before any lane started. Lead ruling 217: no remedy line points at running the task again.
 */
export const TASK_TREE_NOT_STARTED_CONTINUE = "ask it as a normal turn";

/**
 * What a run that saved no tree suggests when it was stopped after lanes of it had started (`TaskTreeCancelledError`):
 * `/tasks` lists them, still running or settled, with their results. Running the task again would start a second copy
 * of a running lane and redo a finished one (lead rulings 196 and 217).
 */
export const TASK_TREE_LANES_STARTED_CONTINUE = "/tasks";

/** A run's drive-stage stop. A run drives only after lanes it dispatched started (`task-tree-run/run.ts`). */
const RUN_DRIVE_STOPPED = /The task tree drive was stopped;/u;

/**
 * The lanes a stopped `/task-tree run` says keep running. Only the stop's message reaches the run receipt
 * (`error`), and after dispatch it names them: `… keeps running in the background (bg-4) — see /tasks …`.
 */
export function taskTreeLanesLeftRunning(error: string | undefined): readonly string[] {
  const named = error !== undefined ? /running in the background \(([^)]*)\)/u.exec(error)?.[1] : undefined;
  return named !== undefined ? named.split(",").map((id) => id.trim()).filter((id) => id.length > 0) : [];
}

/**
 * The `continue` command of a run that saved no tree: `/tasks` when it was stopped after lanes it started, whether
 * the stop names lanes that keep running or (a drive-stage stop) every one had settled; else ask it as a normal turn.
 */
export function taskTreeNoTreeContinueCommand(error: string | undefined): string {
  const lanesStarted = taskTreeLanesLeftRunning(error).length > 0 || (error !== undefined && RUN_DRIVE_STOPPED.test(error));
  return lanesStarted ? TASK_TREE_LANES_STARTED_CONTINUE : TASK_TREE_NOT_STARTED_CONTINUE;
}

/** The drive command that continues `receiptId`: the short form while it is the latest tree. */
export function taskTreeContinueCommand(
  input: Pick<TaskTreeSlashCommandInput, "getReceipts">,
  receiptId: string | undefined,
): string {
  const latest = input.getReceipts().at(-1)?.id;
  return receiptId === undefined || receiptId === latest
    ? "/task-tree drive --until-done"
    : `/task-tree drive ${receiptId} --until-done`;
}

/**
 * The end lines a bounded `/task-tree run` or `/task-tree drive` adds to its receipt (F-TREE-07): `done`
 * only when every node of the tree it ran or drove is done, else `not done` with the stop reason, what still
 * runs and how to continue. A run that persisted no tree (stopped, failed, or a single path) has
 * `target` undefined and says `this run saved no tree`; it never describes an earlier tree. When its
 * `error` is a stop after lanes it started (`taskTreeNoTreeContinueCommand`), it continues with `/tasks`,
 * never a re-run that would start them a second time or redo them.
 */
export function formatTaskTreeBoundedEndLines(
  input: Pick<TaskTreeSlashCommandInput, "getReceipts" | "getBackgroundTasks">,
  target: TaskTreeReceiptTarget | undefined,
  result: unknown,
  error?: string,
): string {
  const stopReason = isJsonObject(result) && typeof result.stopReason === "string" ? result.stopReason : undefined;
  if (target === undefined) {
    return `    not done  this run saved no tree${stopReason !== undefined ? ` · stopped: ${stopReason}` : ""}\n    continue  ${taskTreeNoTreeContinueCommand(error)}\n\n`;
  }
  const status = taskTreeStatusForReceipt(input, target);
  if (status === undefined) return "";
  const nodes = `${status.counts.done} of ${status.counts.total} nodes done`;
  if (status.complete) return `    done      ${nodes}\n\n`;
  const detail = firstFailure(isJsonObject(result) ? result : undefined);
  const outcome = taskTreeUntilDoneOutcome({
    stopReason: boundedStopReason(stopReason),
    status,
    elapsedMs: 0,
    steps: 0,
    limits: taskTreeUntilDoneLimits({}),
    continueCommand: taskTreeContinueCommand(input, "id" in target ? target.id : undefined),
    ...(detail !== undefined ? { detail } : {}),
  });
  return [`    not done  ${nodes} · stopped: ${stopReason ?? "unknown"}`, ...taskTreeStateLines(outcome)].join("\n") + "\n\n";
}

/** A run's (`drive_merge_pending`) and a drive's (`merge_pending`) stop reason, as the outcome's. */
function boundedStopReason(stopReason: string | undefined): TaskTreeUntilDoneStopReason {
  switch (stopReason) {
    case "merge_pending":
    case "drive_merge_pending":
      return "merge_pending";
    case "blocked":
    case "drive_blocked":
      return "blocked";
    default:
      return "stalled";
  }
}

/**
 * Runs `/task-tree run|drive --until-done`. The caller has checked that the run or drive runtime exists.
 * Every line goes out as it happens (in JSON mode one `taskTreeProgress` object per line), so the input
 * loop is never blocked without output; the last line is the outcome.
 */
export async function runTaskTreeUntilDoneCommand(
  input: TaskTreeSlashCommandInput,
  request: TaskTreeUntilDoneCommandRequest,
): Promise<void> {
  const limits = taskTreeUntilDoneLimits(request);
  const startedAt = Date.now();
  const write = (text: string): void => writeOut(input.io, text);
  const emit = (event: TaskTreeUntilDoneEvent): void => {
    if (!request.json) {
      write(formatTaskTreeUntilDoneEvent(event));
      return;
    }
    write(`${JSON.stringify(event.kind === "outcome"
      ? { taskTree: event.outcome }
      : { taskTreeProgress: { protocol: OMEGA_CHAT_TASK_TREE_UNTIL_DONE_PROTOCOL, ...event } })}\n`);
  };
  const elapsed = (): number => Date.now() - startedAt;
  if (!request.json) {
    write(formatTaskTreeUntilDoneHeader({ command: request.mode === "run" ? "/task-tree run" : "/task-tree drive", route: request.route, limits }));
  }

  let receiptId: string | undefined;
  let stepsSoFar = 0;
  if (request.mode === "run") {
    emit({ kind: "working", elapsedMs: elapsed(), activity: `planning and dispatching: ${request.task ?? ""}` });
    const ticker = setInterval(() => {
      emit({ kind: "working", elapsedMs: elapsed(), activity: "still planning and dispatching" });
    }, TASK_TREE_UNTIL_DONE_HEARTBEAT_MS);
    ticker.unref?.();
    let run: Awaited<ReturnType<NonNullable<TaskTreeSlashCommandInput["runTaskTree"]>>>;
    try {
      run = await input.runTaskTree!({
        task: request.task ?? "",
        route: request.route,
        json: request.json,
        maxSteps: 1,
        ...(request.maxLaunches !== undefined ? { maxLaunches: request.maxLaunches } : {}),
      });
    } finally {
      clearInterval(ticker);
    }
    const result = isJsonObject(run.receipt.result) ? run.receipt.result : undefined;
    receiptId = run.receipt.persistedReceipts[0];
    if (!run.receipt.ok || receiptId === undefined) {
      if (!request.json) write(formatTaskTreeOperatorRunReceipt(run.receipt, false));
      const outcome = {
        ...taskTreeUntilDoneOutcome({
          stopReason: "not_started",
          status: undefined,
          elapsedMs: elapsed(),
          steps: 1,
          limits,
          continueCommand: taskTreeNoTreeContinueCommand(run.receipt.error),
        }),
        detail: run.receipt.error ?? (result?.stopReason === "single_path"
          ? "the planner chose a single path, so there is no tree to drive"
          : `the run saved no tree (${String(result?.stopReason ?? "no receipt")})`),
      };
      emit({ kind: "outcome", elapsedMs: outcome.elapsedMs, outcome });
      return;
    }
    const drive = isJsonObject(result?.drive) ? result.drive : undefined;
    stepsSoFar = 1 + (typeof drive?.stepCount === "number" ? drive.stepCount : 0);
    const planned = taskTreeStatusForReceipt(input, { id: receiptId });
    emit({
      kind: "working",
      elapsedMs: elapsed(),
      activity: `step 1: planned ${planned?.counts.total ?? 0} node${planned?.counts.total === 1 ? "" : "s"} and dispatched the first wave`,
    });
  } else {
    const selected = selectTaskTreeReceipt(input.getReceipts(), request.receiptId !== undefined ? { id: request.receiptId } : { latest: true });
    if (selected === undefined) {
      write(formatNoTaskTreeReceipt(request.json, input.getReceipts().length, request.receiptId));
      return;
    }
    receiptId = selected.id;
  }

  if (receiptId === undefined) return;
  const targetReceiptId: string = receiptId;
  await driveTaskTreeUntilDone({
    status: () => taskTreeStatusForReceipt(input, { id: targetReceiptId }),
    step: async () => driveStepResult((await input.driveTaskTree!({
      receiptId: targetReceiptId,
      latest: false,
      route: request.route,
      json: true,
      maxSteps: 1,
      ...(request.maxLaunches !== undefined ? { maxLaunches: request.maxLaunches } : {}),
    })).receipt),
    waitForLanes: async (maxMs) => {
      if (input.waitForRunningBackgroundTasks !== undefined) {
        await input.waitForRunningBackgroundTasks(maxMs);
      } else {
        await new Promise<void>((done) => setTimeout(done, maxMs));
      }
    },
    emit,
    ...(input.getSignal !== undefined ? { signal: input.getSignal } : {}),
    continueCommand: taskTreeContinueCommand(input, targetReceiptId),
    receiptId: targetReceiptId,
  }, limits, startedAt, stepsSoFar);
}

function driveStepResult(receipt: TaskTreeOperatorDriveReceipt): TaskTreeUntilDoneStepResult {
  const result = isJsonObject(receipt.result as JsonValue | undefined) ? receipt.result as JsonObject : undefined;
  const stopReason = typeof result?.stopReason === "string" ? result.stopReason : undefined;
  const detail = receipt.error ?? (typeof result?.error === "string" ? result.error : undefined) ?? firstFailure(result);
  return {
    ok: receipt.ok,
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}

/** The first `failed[]` node reason or `error` text inside a drive result, e.g. `check: dependency_base_conflict:…`. */
function firstFailure(value: JsonValue | undefined, depth = 0): string | undefined {
  if (depth > 8 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstFailure(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const failed = value.failed;
  if (Array.isArray(failed)) {
    for (const entry of failed) {
      if (isJsonObject(entry) && typeof entry.reason === "string") {
        const id = typeof entry.nodeId === "string" ? entry.nodeId : isJsonObject(entry.node) && typeof entry.node.id === "string" ? entry.node.id : entry.id;
        const node = typeof id === "string" ? `${id}: ` : "";
        return `${node}${entry.reason}`;
      }
    }
  }
  if (value.ok === false && typeof value.error === "string") return value.error;
  for (const key of ["steps", "result", "drive", "dispatch"]) {
    const found = firstFailure(value[key], depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * F-TREE-07 — a bounded `/task-tree run` or `/task-tree drive` (no `--until-done`) is one tool call that can
 * run a long society or direct step. Without `--json`, it prints a still-working line every `heartbeatMs`
 * while it runs, so the input loop is never blocked without output.
 */
export async function withTaskTreeStillWorking<T>(
  input: Pick<TaskTreeSlashCommandInput, "io">,
  json: boolean,
  command: "/task-tree run" | "/task-tree drive",
  work: () => Promise<T>,
  heartbeatMs: number = TASK_TREE_UNTIL_DONE_HEARTBEAT_MS,
): Promise<T> {
  if (json) return await work();
  const startedAt = Date.now();
  const ticker = setInterval(() => {
    writeOut(input.io, `  +${formatDuration(Date.now() - startedAt)}  ${command} still working; it prints its receipt when it stops (--until-done prints each step)\n`);
  }, heartbeatMs);
  ticker.unref?.();
  try {
    return await work();
  } finally {
    clearInterval(ticker);
  }
}
