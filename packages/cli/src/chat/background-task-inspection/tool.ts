import { withBuiltInToolIdentity, type JsonValue, type ToolDefinition } from "@omega/core";
import { findBackgroundTask } from "../background-tasks.js";
import { parseBackgroundTaskInspectionInput } from "./input.js";
import {
  backgroundTaskDetailInspectionReceipt,
  backgroundTaskListInspectionReceipt,
  backgroundTaskRuntimeUnavailableReceipt,
} from "./receipts.js";
import type {
  BackgroundTaskInspectionToolInput,
  CreateBackgroundTaskInspectionToolOptions,
} from "./types.js";

export function createBackgroundTaskInspectionTool(
  options: CreateBackgroundTaskInspectionToolOptions,
): ToolDefinition<BackgroundTaskInspectionToolInput, JsonValue> {
  return {
    name: "inspect_background_tasks",
    description:
      "Read current background sub-agent lanes and their artifacts. Use after start_background_task or " +
      "dispatch_task_tree to inspect status, task-tree origins, artifacts, and merge commands before claiming results.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional background task or artifact id to inspect, e.g. bg-1." },
        waitMs: {
          type: "number",
          description: "Optional bounded wait before reading, capped at 2000ms. With id, waits only for that task.",
        },
      },
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("inspect_background_tasks", {
      title: "Inspect background tasks",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "Read-only inspection of local background task state." },
      provenance: { kind: "local", source: "@omega/cli/chat/background-task-inspection-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const request = parseBackgroundTaskInspectionInput(rawInput);
      const tasks = options.getTasks();
      if (tasks === undefined) {
        return backgroundTaskRuntimeUnavailableReceipt() as JsonValue;
      }
      if (request.waitMs > 0) {
        if (request.id === undefined) {
          await options.waitForRunningTasks?.(request.waitMs);
        } else {
          const selected = findBackgroundTask(tasks, request.id);
          // Waiting is useful only while this exact lane is live. A completed/failed/cancelled
          // target returns immediately, and another running lane can never delay this detail read.
          if (selected?.status === "running") {
            await options.waitForTask?.(selected.id, request.waitMs);
          }
        }
      }
      const freshTasks = options.getTasks();
      if (freshTasks === undefined) {
        return backgroundTaskRuntimeUnavailableReceipt() as JsonValue;
      }
      if (request.id !== undefined) {
        return backgroundTaskDetailInspectionReceipt({
          id: request.id,
          tasks: freshTasks,
          waitMs: request.waitMs,
        }) as JsonValue;
      }
      return backgroundTaskListInspectionReceipt({
        tasks: freshTasks,
        waitMs: request.waitMs,
      }) as JsonValue;
    },
  };
}
