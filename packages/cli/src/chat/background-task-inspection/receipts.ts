import type { JsonObject } from "@omega/core";
import {
  buildTeamArtifactProtocol,
  buildTeamProtocol,
  findBackgroundTask,
  type ChatBackgroundTask,
} from "../background-tasks.js";
import { taskSnapshot } from "../status-formatters.js";
import { OMEGA_CHAT_BACKGROUND_INSPECTION_PROTOCOL } from "./types.js";

function counts(tasks: readonly ChatBackgroundTask[]): JsonObject {
  return {
    total: tasks.length,
    running: tasks.filter((task) => task.status === "running").length,
    done: tasks.filter((task) => task.status === "done").length,
    failed: tasks.filter((task) => task.status === "failed").length,
    stale: tasks.filter((task) => task.status === "stale").length,
    cancelled: tasks.filter((task) => task.status === "cancelled").length,
  };
}

function taskIsTerminal(task: ChatBackgroundTask): boolean {
  return task.status === "done" || task.status === "failed" || task.status === "cancelled";
}

export function backgroundTaskListInspectionReceipt(input: {
  readonly tasks: readonly ChatBackgroundTask[];
  readonly waitMs: number;
}): JsonObject {
  return {
    ok: true,
    protocol: OMEGA_CHAT_BACKGROUND_INSPECTION_PROTOCOL,
    mode: "list",
    readOnly: true,
    waitMs: input.waitMs,
    counts: counts(input.tasks),
    tasks: input.tasks.map(taskSnapshot),
    team: buildTeamProtocol(input.tasks) as unknown as JsonObject,
    nextActions: [
      "Use id with inspect_background_tasks to inspect one background artifact.",
      "Treat background artifacts as advisory until merged through /merge-task.",
    ],
  };
}

export function backgroundTaskDetailInspectionReceipt(input: {
  readonly id: string;
  readonly tasks: readonly ChatBackgroundTask[];
  readonly waitMs: number;
}): JsonObject {
  const task = findBackgroundTask(input.tasks, input.id);
  if (task === undefined) {
    return {
      ok: false,
      protocol: OMEGA_CHAT_BACKGROUND_INSPECTION_PROTOCOL,
      mode: "detail",
      readOnly: true,
      id: input.id,
      waitMs: input.waitMs,
      terminal: false,
      artifactReady: false,
      reason: "not_found",
      counts: counts(input.tasks),
      nextActions: ["Call inspect_background_tasks without id to list available task ids."],
    };
  }
  const snapshot = taskSnapshot(task);
  const artifact = task.artifact;
  return {
    // This receipt reports whether the STATUS READ succeeded. Lane outcome and artifact readiness
    // are separate fields; a healthy running lane must not paint as a failed tool invocation.
    ok: true,
    protocol: OMEGA_CHAT_BACKGROUND_INSPECTION_PROTOCOL,
    mode: "detail",
    readOnly: true,
    id: task.id,
    waitMs: input.waitMs,
    terminal: taskIsTerminal(task),
    artifactReady: artifact !== undefined,
    task: snapshot,
    ...(artifact !== undefined ? { teamArtifact: buildTeamArtifactProtocol(task, artifact) as unknown as JsonObject } : {}),
    ...(task.status !== "done" ? { reason: task.status } : artifact === undefined ? { reason: "no_artifact" } : {}),
    nextActions: [
      artifact !== undefined
        ? `Review ${artifact.id}; merge only through /merge-task ${task.id}.`
        : task.status === "running"
          ? "The task is still running; no mergeable artifact is available yet."
          : "No mergeable artifact is available for this task.",
    ],
  };
}

export function backgroundTaskRuntimeUnavailableReceipt(): JsonObject {
  return {
    ok: false,
    protocol: OMEGA_CHAT_BACKGROUND_INSPECTION_PROTOCOL,
    mode: "unavailable",
    readOnly: true,
    reason: "background_runtime_not_ready",
  };
}
