/** What `/forget` leaves alone although it holds the forgotten text: the goal of a running `/goal run`, the goal set with `/goal <text>`, and the plan file of this session. */
import { readFileSync } from "node:fs";
import { type ErasedText, holdsForgotten } from "./forgotten-text.js";
import { recordMatchesForgetQuery } from "./memory-operator.js";
import { chatPlanFilePath } from "./plan-file.js";

/** One line for each that holds what was asked for, or a fact that was just erased. Nothing is changed. */
export function forgetStillUsedLines(input: {
  /** The words of `/forget`; empty when memories were chosen by their ids. */
  readonly query: string;
  readonly erased: readonly ErasedText[];
  /** The goal as the user typed it, while its loop runs. */
  readonly runningGoal?: string | undefined;
  /** The goal set with `/goal <text>`, which goes with every message. */
  readonly activeGoal?: string | undefined;
  readonly sessionId: string;
  readonly workspaceRoot?: string | undefined;
}): readonly string[] {
  const holdsErased = holdsForgotten(input.erased, input.query);
  const holds = (content: string | undefined): boolean =>
    content !== undefined &&
    (recordMatchesForgetQuery({ content }, input.query) || holdsErased(content));
  const lines: string[] = [];
  if (holds(input.runningGoal)) lines.push("the running goal still uses it; /goal stop ends it");
  if (holds(input.activeGoal)) lines.push("the active goal still uses it; /goal clear ends it");
  const planFile =
    input.workspaceRoot === undefined
      ? undefined
      : chatPlanFilePath(input.sessionId, input.workspaceRoot);
  if (planFile !== undefined && holds(textOf(planFile))) {
    lines.push(`the plan file still holds it; /forget does not change that file: ${planFile}`);
  }
  return lines;
}

function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return ""; // no plan in this session
  }
}
