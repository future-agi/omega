/**
 * The working time of one managed task, and the `perTask.maxWallMs` limit on it.
 *
 * Only time in which a drive ran counts. Time in the queue, while paused, while waiting for an approval
 * and while no server ran the task does not. Each drive adds its own time to a total kept beside the
 * transcript checkpoint, so stopping and continuing a task never starts the count again.
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ManagedAgentError } from "../errors.js";
import { MAX_NODE_TIMEOUT_MS } from "../spec.js";
import type { ManagedTaskRecord } from "../types.js";
import { transcriptCheckpointPath } from "./checkpoint.js";

const WORK_TIME_PROTOCOL = "omega-agent-loop-work-time/v1" as const;
const MAX_SAVE_EVERY_MS = 5_000;

export interface PerTaskDeadline {
  readonly signal: AbortSignal | undefined;
  /** Set once the limit is reached: what happened, and which setting gives the task more time. */
  expiredReason(): string | undefined;
  dispose(): void;
}

/** Create one drive-scoped wall deadline without changing the process-lifetime monthly watchdog. */
export function createPerTaskDeadline(
  parent: AbortSignal | undefined,
  maxWallMs: number | undefined,
  task: ManagedTaskRecord,
  hostStateDir: string,
): PerTaskDeadline {
  if (maxWallMs === undefined) {
    return { signal: parent, expiredReason: () => undefined, dispose: () => {} };
  }
  if (!Number.isSafeInteger(maxWallMs) || maxWallMs <= 0 || maxWallMs > MAX_NODE_TIMEOUT_MS) {
    throw new ManagedAgentError(
      "invalid_budget",
      `budget.perTask.maxWallMs must be a positive safe integer no greater than ${MAX_NODE_TIMEOUT_MS}.`,
      { value: String(maxWallMs), max: MAX_NODE_TIMEOUT_MS },
    );
  }
  const file = path.join(hostStateDir, ".omega", "agent-loop.work-time.v1.json");
  // A monotonic clock: a corrected system clock is not working time, nor is a sleeping machine (but on macOS this clock goes on while it sleeps).
  const startedAt = performance.now();
  const saveEveryMs = Math.min(MAX_SAVE_EVERY_MS, Math.ceil(maxWallMs / 100));
  let earlierMs = readWorkedMs(file, task.id) ?? estimateWorkedMs(task, hostStateDir);
  const workedMs = (): number => earlierMs + (performance.now() - startedAt);
  // While it runs, the time until the next save is counted ahead, so a killed server loses none, unless something blocked the process and kept this timer from running.
  if (!writeWorkedMs(file, task.id, workedMs() + saveEveryMs)) {
    // A total that cannot be saved would be forgotten at each stop: count from the task's creation.
    earlierMs = sinceCreationMs(task);
  }
  const saving = setInterval(
    () => writeWorkedMs(file, task.id, workedMs() + saveEveryMs),
    saveEveryMs,
  );
  saving.unref();

  const controller = new AbortController();
  let reason: string | undefined;
  const expire = (): void => {
    reason =
      `Task exceeded perTask.maxWallMs (${maxWallMs} ms). It used up its time limit of ${durationText(maxWallMs)}. ` +
      "To give it more time, raise maxWallMs in the agent's perTask budget.";
    controller.abort(new Error(reason));
  };
  const remainingMs = maxWallMs - earlierMs;
  const timer = remainingMs > 0 ? setTimeout(expire, remainingMs) : undefined;
  if (timer === undefined) {
    expire();
  }
  return {
    signal: parent !== undefined ? AbortSignal.any([parent, controller.signal]) : controller.signal,
    expiredReason: () => reason,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      clearInterval(saving);
      writeWorkedMs(file, task.id, workedMs());
    },
  };
}

function readWorkedMs(file: string, taskId: string): number | undefined {
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as {
      protocol?: unknown;
      taskId?: unknown;
      workedMs?: unknown;
    };
    return saved.protocol === WORK_TIME_PROTOCOL &&
      saved.taskId === taskId &&
      typeof saved.workedMs === "number" &&
      Number.isFinite(saved.workedMs) &&
      saved.workedMs >= 0
      ? saved.workedMs
      : undefined;
  } catch {
    return undefined;
  }
}

function writeWorkedMs(file: string, taskId: string, workedMs: number): boolean {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      JSON.stringify({ protocol: WORK_TIME_PROTOCOL, taskId, workedMs: Math.ceil(workedMs) }),
      "utf8",
    );
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * The working time of a task that has no saved total: one that never ran, or one that an older Omega
 * stopped. That one worked at most until it last wrote its transcript or tool journal; without either,
 * the time its finished steps took is all that is known. A step without a usable time, in a record a host
 * made or changed, may have taken all the time since the task's creation.
 */
function estimateWorkedMs(task: ManagedTaskRecord, hostStateDir: string): number {
  const lastWriteMs = Math.max(
    modifiedAtMs(transcriptCheckpointPath(hostStateDir)),
    modifiedAtMs(path.join(hostStateDir, ".omega", "agent-loop.tools.v1.json")),
  );
  const untilLastWriteMs = lastWriteMs - Date.parse(task.createdAt);
  const estimate = Number.isFinite(untilLastWriteMs)
    ? untilLastWriteMs
    : task.stepResults.reduce(
        (sum, { durationMs }) =>
          sum +
          (Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : Number.POSITIVE_INFINITY),
        0,
      );
  return Math.min(Math.max(0, estimate), sinceCreationMs(task));
}

function modifiedAtMs(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

function sinceCreationMs(task: ManagedTaskRecord): number {
  const elapsedMs = Date.now() - Date.parse(task.createdAt);
  return Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : Number.POSITIVE_INFINITY;
}

/** "30 minutes", "1 minute 30 seconds", "500 ms". */
function durationText(ms: number): string {
  const unit = (value: number, name: string): string => `${value} ${name}${value === 1 ? "" : "s"}`;
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return unit(ms / 1_000, "second");
  const wholeSeconds = Math.round(ms / 1_000);
  const minutes = Math.floor(wholeSeconds / 60);
  const seconds = wholeSeconds % 60;
  return seconds === 0
    ? unit(minutes, "minute")
    : `${unit(minutes, "minute")} ${unit(seconds, "second")}`;
}
