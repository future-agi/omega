import type { JsonObject } from "@omega/core";
import {
  parseTaskTreeBackgroundContinuationPrompt,
  type TaskTreeBackgroundContinuationSpec,
  type TaskTreeContinuationRoute,
} from "./task-tree-continuation-hint.js";

export const CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PROTOCOL =
  "omega-chat-workflow-task-tree-continuation/v0" as const;
export const CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PREFIX =
  "OMEGA_WORKFLOW_TASK_TREE_CONTINUATION " as const;
export const TASK_TREE_CONTINUATION_TOOL_CALL_ID =
  "omega-workflow-drive-task-tree" as const;

export interface ChatWorkflowTaskTreeContinuationControl {
  readonly protocol: typeof CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PROTOCOL;
  readonly route: "task_tree_continuation";
  readonly source: "continuation_hint";
  readonly suggestedTool: "drive_task_tree";
  readonly latest: true;
  readonly waitMs: number;
  readonly maxSteps: number;
  readonly taskTreeRoute: TaskTreeContinuationRoute;
}

export interface ChatWorkflowTaskTreeContinuationControlMessage {
  readonly role: "developer";
  readonly content: string;
}

export function chatWorkflowTaskTreeContinuationControlMessage(
  spec: TaskTreeBackgroundContinuationSpec,
): ChatWorkflowTaskTreeContinuationControlMessage {
  const control: ChatWorkflowTaskTreeContinuationControl = {
    protocol: CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PROTOCOL,
    route: "task_tree_continuation",
    source: "continuation_hint",
    suggestedTool: "drive_task_tree",
    latest: true,
    waitMs: spec.waitMs,
    maxSteps: spec.maxSteps,
    taskTreeRoute: spec.route,
  };
  return {
    role: "developer",
    content: [
      `${CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PREFIX}${JSON.stringify(control)}`,
      "",
      "Omega task-tree continuation: continue the latest durable task-tree receipt instead of replanning.",
      "Call drive_task_tree exactly once with latest:true and the route/wait/maxSteps from this control record.",
      "Preserve safety gates; the drive tool may still require approval before it starts background or society work.",
    ].join("\n"),
  };
}

export function chatWorkflowTaskTreeContinuationControlMessageFromPrompt(
  text: string,
): ChatWorkflowTaskTreeContinuationControlMessage | undefined {
  const spec = parseTaskTreeBackgroundContinuationPrompt(text);
  return spec === undefined ? undefined : chatWorkflowTaskTreeContinuationControlMessage(spec);
}

export function parseChatWorkflowTaskTreeContinuationControl(
  content: string,
): ChatWorkflowTaskTreeContinuationControl | undefined {
  const line = content
    .split(/\r?\n/)
    .find((part) => part.startsWith(CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PREFIX));
  if (line === undefined) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(line.slice(CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PREFIX.length)) as Partial<ChatWorkflowTaskTreeContinuationControl>;
    if (
      parsed.protocol !== CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PROTOCOL ||
      parsed.route !== "task_tree_continuation" ||
      parsed.source !== "continuation_hint" ||
      parsed.suggestedTool !== "drive_task_tree" ||
      parsed.latest !== true
    ) {
      return undefined;
    }
    const waitMs = boundedInteger(parsed.waitMs, 0, 2_000);
    const maxSteps = boundedInteger(parsed.maxSteps, 1, 6);
    const taskTreeRoute = parseTaskTreeRoute(parsed.taskTreeRoute);
    if (waitMs === undefined || maxSteps === undefined || taskTreeRoute === undefined) {
      return undefined;
    }
    return {
      protocol: CHAT_WORKFLOW_TASK_TREE_CONTINUATION_CONTROL_PROTOCOL,
      route: "task_tree_continuation",
      source: "continuation_hint",
      suggestedTool: "drive_task_tree",
      latest: true,
      waitMs,
      maxSteps,
      taskTreeRoute,
    };
  } catch {
    return undefined;
  }
}

export function taskTreeContinuationDriveInput(
  control: ChatWorkflowTaskTreeContinuationControl,
): JsonObject {
  return {
    latest: true,
    waitMs: control.waitMs,
    maxSteps: control.maxSteps,
    route: control.taskTreeRoute,
  };
}

function boundedInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const bounded = Math.max(min, Math.min(Math.floor(value), max));
  return bounded;
}

function parseTaskTreeRoute(value: unknown): TaskTreeContinuationRoute | undefined {
  return value === "auto" || value === "background" || value === "direct" || value === "elastic" || value === "society"
    ? value
    : undefined;
}
