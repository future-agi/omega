import type { JsonObject } from "@omega/core";
import { DEFAULT_TASK_TREE_ADVANCE_ROUTE } from "./task-tree-advance/types.js";

export const OMEGA_CHAT_TASK_TREE_CONTINUATION_HINT_PROTOCOL = "omega-chat-task-tree-continuation-hint/v0" as const;

export type TaskTreeContinuationRoute = "auto" | "background" | "direct" | "elastic" | "society";

const DEFAULT_CONTINUATION_EVENT = "task-tree:background:done" as const;
export const DEFAULT_TASK_TREE_CONTINUATION_ROUTE: TaskTreeContinuationRoute = DEFAULT_TASK_TREE_ADVANCE_ROUTE;
const DEFAULT_WAIT_MS = 1500;
const DEFAULT_MAX_STEPS = 3;

export interface TaskTreeBackgroundContinuationSpec {
  readonly route: TaskTreeContinuationRoute;
  readonly waitMs: number;
  readonly maxSteps: number;
}

export function taskTreeBackgroundContinuationPrompt(input: {
  readonly route?: TaskTreeContinuationRoute;
  readonly waitMs?: number;
  readonly maxSteps?: number;
} = {}): string {
  const route = input.route ?? DEFAULT_TASK_TREE_CONTINUATION_ROUTE;
  const waitMs = input.waitMs ?? DEFAULT_WAIT_MS;
  const maxSteps = input.maxSteps ?? DEFAULT_MAX_STEPS;
  return [
    "Continue the latest Omega task tree now that a background lane finished.",
    `Call drive_task_tree with latest:true, waitMs:${waitMs}, maxSteps:${maxSteps}, route:${route}.`,
    "Inspect receipts/artifacts first, continue unblocked background or society work, and report done/running/blocked status without claiming unverified completion.",
  ].join(" ");
}

export function parseTaskTreeBackgroundContinuationPrompt(text: string): TaskTreeBackgroundContinuationSpec | undefined {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (!normalized.toLowerCase().startsWith("continue the latest omega task tree now that a background lane finished.")) {
    return undefined;
  }
  const match = /\bCall drive_task_tree with latest:true, waitMs:(\d+), maxSteps:(\d+), route:(auto|background|direct|elastic|society)\./iu.exec(normalized);
  if (match === null) {
    return undefined;
  }
  const waitMs = Number(match[1]);
  const maxSteps = Number(match[2]);
  if (!Number.isFinite(waitMs) || waitMs < 0 || !Number.isFinite(maxSteps) || maxSteps <= 0) {
    return undefined;
  }
  return {
    waitMs: Math.floor(waitMs),
    maxSteps: Math.floor(maxSteps),
    route: match[3] as TaskTreeContinuationRoute,
  };
}

export function taskTreeBackgroundContinuationHint(input: {
  readonly route?: TaskTreeContinuationRoute;
  readonly waitMs?: number;
  readonly maxSteps?: number;
} = {}): JsonObject {
  const route = input.route ?? DEFAULT_TASK_TREE_CONTINUATION_ROUTE;
  const waitMs = input.waitMs ?? DEFAULT_WAIT_MS;
  const maxSteps = input.maxSteps ?? DEFAULT_MAX_STEPS;
  const prompt = taskTreeBackgroundContinuationPrompt({ route, waitMs, maxSteps });
  return {
    protocol: OMEGA_CHAT_TASK_TREE_CONTINUATION_HINT_PROTOCOL,
    kind: "event",
    event: DEFAULT_CONTINUATION_EVENT,
    eventNames: [DEFAULT_CONTINUATION_EVENT, "background:done"],
    prompt,
    scheduleTask: {
      name: "schedule_task",
      input: {
        when: `on-event ${DEFAULT_CONTINUATION_EVENT}`,
        prompt,
      },
      approvalRequired: true,
    },
    driveTaskTree: {
      name: "drive_task_tree",
      input: {
        latest: true,
        waitMs,
        maxSteps,
        route,
      },
    },
    safety: "Scheduling is explicit and approval-gated; this hint does not run future work by itself.",
  };
}

export function taskTreeNeedsBackgroundContinuationHint(stopReason: string): boolean {
  return stopReason === "dispatch_background_started" ||
    stopReason === "drive_background_started" ||
    stopReason === "background_started" ||
    stopReason === "drive_waiting_or_running" ||
    stopReason === "waiting_or_running";
}
