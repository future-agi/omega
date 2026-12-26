// A run whose result was too large for its worker to return: one concern. The worker answers it failed, with its size and
// without its steps and checkpoints (worker/exec.ts), but Studio has stored each of them as it happened. The failed run keeps
// those, and says what it reached and how to go on.

import type { AgentWorkflowRunOutput } from "@omega/core";
import { isRunResultTooLarge } from "../worker/exec.js";
import type { StudioRecordedProgress } from "./recorded-progress.js";

/** `returned`, or, when it is a run too large to return, that failed run with what Studio stored of it. `forks`: this workflow's runs can be forked. */
export function keepTooLargeRun(
  returned: AgentWorkflowRunOutput,
  recorded: Pick<StudioRecordedProgress, "steps" | "checkpoints">,
  forks: boolean,
): AgentWorkflowRunOutput {
  const reason = isRunResultTooLarge(returned);
  if (reason === undefined || recorded.steps.length + recorded.checkpoints.length === 0)
    return returned;
  const step = recorded.steps.at(-1),
    checkpoint = recorded.checkpoints.at(-1);
  const reached = step === undefined ? "" : `; the last step is ${JSON.stringify(step.nodeId)}`;
  // The step that made the result too large can be stored without the checkpoint after it: a fork then runs it again.
  const held = checkpoint?.state.steps;
  const again =
    step !== undefined && Array.isArray(held) && held.length < recorded.steps.length
      ? `; it runs ${JSON.stringify(step.nodeId)} again`
      : "";
  // A checkpoint with nothing after it is a run that had ended, only its result did not come through: a fork from it has nothing to run.
  const ended = checkpoint?.phase === "finished";
  const onward =
    checkpoint === undefined
      ? ""
      : forks && checkpoint.nextNodeIds.length > 0
        ? ` Fork the run from its last checkpoint, ${checkpoint.id}, to go on from there${again}.`
        : ` The last checkpoint is ${checkpoint.id}.`;
  return {
    ...returned,
    supersteps: Math.max(
      returned.supersteps,
      checkpoint === undefined ? 0 : checkpoint.superstep + 1,
    ),
    output: {
      error: `${reason}. ${ended ? "The run had reached its end" : "The run stopped there"} and keeps its ${counted(recorded.steps.length, "step")} and ${counted(recorded.checkpoints.length, "checkpoint")}${reached}.${onward}`,
    },
    steps: [...recorded.steps],
    checkpoints: [...recorded.checkpoints],
  };
}

function counted(count: number, what: string): string {
  return `${count} ${what}${count === 1 ? "" : "s"}`;
}
