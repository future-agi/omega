// What the events of a run still tell of it when it was stored without its steps and checkpoints: one concern. Up to 1.13.0 a run
// whose result was too large for its worker to return was stored failed and empty (runs/too-large-run.ts), over the steps and
// checkpoints that stood in the run index. Its record kept its events: each finished step and each checkpoint is one. A read of
// such a run takes them from there, so it shows them again and can be forked. Nothing is written: the record stays as it is.

import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStepResult,
  JsonObject,
  WorkflowRunRecord,
} from "@omega/core";
import { parseStudioCheckpoint } from "@omega/studio-protocol";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { isRunResultTooLarge } from "../worker/exec.js";
import { sharingParts } from "./checkpoint-difference.js";
import type { StudioRecordedProgress } from "./recorded-progress.js";
import { keepTooLargeRun } from "./too-large-run.js";

/** The record, or, of a run stored failed and empty because it was too large to return, that run with what its events hold. */
export function withRecordedEvents(record: WorkflowRunRecord): WorkflowRunRecord {
  if (isRunResultTooLarge(record.run) === undefined) return record;
  try {
    // A bridged run's events tell the steps of its graph, not its own, and it goes on from its framework's checkpoints.
    if (isBridgeWorkflow(record.workflow)) return record;
    const progress = progressOf(record.streamEvents ?? []);
    for (const checkpoint of progress.checkpoints) parseStudioCheckpoint(checkpoint);
    const run = keepTooLargeRun(record.run, progress, !isOmegaAgentWorkflow(record.workflow));
    if (run === record.run) return record;
    const output =
      progress.forked && isObject(run.output)
        ? {
            error: `${String(run.output.error)} The checkpoints before its fork are in the run it was forked from.`,
          }
        : run.output;
    return { ...record, run: { ...run, output } };
  } catch {
    return record;
  } // events that cannot be read as a run's: the run is shown as it was stored
}

/** A run's steps and checkpoints as its events tell them, in order. `forked`: its first checkpoint holds steps that no event tells. */
export function progressOf(
  events: readonly JsonObject[],
): Pick<StudioRecordedProgress, "steps" | "checkpoints"> & { readonly forked: boolean } {
  const checkpoints: AgentWorkflowCheckpoint[] = [],
    seen = new Set<string>();
  // The steps up to the last checkpoint, and those since. An attempt that goes on from there runs these again, and its own then count.
  let steps: readonly AgentWorkflowStepResult[] = [],
    since: AgentWorkflowStepResult[] = [],
    forked = false;
  for (const event of events) {
    if (Array.isArray(event.path) && event.path.length > 0) continue;
    if (event.kind === "workflow.started") since = [];
    if (isObject(event.step)) since.push(event.step as unknown as AgentWorkflowStepResult);
    const checkpoint = isObject(event.checkpoint)
      ? (event.checkpoint as unknown as AgentWorkflowCheckpoint)
      : undefined;
    if (
      checkpoint === undefined ||
      typeof checkpoint.id !== "string" ||
      !isObject(checkpoint.state) ||
      seen.has(checkpoint.id)
    )
      continue;
    // A checkpoint holds every step before it, a fork's also those from before the fork.
    const held = Array.isArray(checkpoint.state.steps)
      ? (checkpoint.state.steps as unknown as AgentWorkflowStepResult[])
      : undefined;
    if (checkpoints.length === 0 && held !== undefined) forked = held.length > since.length;
    steps = held ?? [...steps, ...since];
    since = [];
    seen.add(checkpoint.id);
    checkpoints.push(sharingParts(checkpoints.at(-1), checkpoint));
  }
  return { steps: [...steps, ...since], checkpoints, forked };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
