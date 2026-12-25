import { formatTuiTurnError } from "./tui/turn-error-copy.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import { turnFailureHeadline } from "./tui/notify-policy.js";
import {
  bestOfTaskRunning,
  scriptLaneRetryHint,
  taskTreeRetryInstruction,
  type ChatBackgroundTask,
} from "./background-tasks.js";

/**
 * What the chat says when a background task ends in failure: which one, why, and what to do next. Undefined for an
 * attempt that a best-of task runs and for a step of a script: what started them reports how they ended.
 */
export function backgroundFailureLine(
  task: ChatBackgroundTask,
  tasks: readonly ChatBackgroundTask[],
): string | undefined {
  if (bestOfTaskRunning(task, tasks) !== undefined || scriptLaneRetryHint(task) !== undefined)
    return undefined;
  const error = task.error ?? "no reason reported";
  // The same plain words as for a failed turn, when the failure is a known one.
  const reason = turnFailureHeadline(formatTuiTurnError(error)) || safeTuiDetailText(error);
  const retry = taskTreeRetryInstruction(task) ?? `/resume-task ${task.id}`;
  return `✗ background task ${task.id} failed: ${reason}\n  try again: ${retry} · details: /task ${task.id}`;
}
