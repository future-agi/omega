// What a run's recorder has written so far: one concern. The recorders (runs/checkpoint-persistence.ts and its async twin) keep
// their steps and checkpoints to themselves; the attempt that ends (run-execution.ts) asks for them here.

import type { AgentWorkflowCheckpoint, AgentWorkflowStepResult } from "@omega/core";

/** The steps and checkpoints an attempt has recorded so far, with those it began from. The recorder's own lists: they grow. */
export interface StudioRecordedProgress {
  readonly steps: readonly AgentWorkflowStepResult[];
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
  /** How many of the checkpoints the run index held after the attempt's last write of them: none with durability `exit` (runs/durability.ts). */
  readonly indexed: number;
}

const progress = new WeakMap<object, StudioRecordedProgress>();

/** A recorder's lists, given when it is made, and again with `indexed` after each write of its checkpoints to the run index. */
export function trackRecordedProgress(recorder: object, recorded: StudioRecordedProgress): void {
  progress.set(recorder, recorded);
}

const forgets = new WeakMap<object, () => void>();

/** A recorder says how it lets go of what it recorded. */
export function onForgetRecorded(recorder: object, forget: () => void): void {
  forgets.set(recorder, forget);
}

/** The attempt is over: its recorder may be asked once more, by an event that comes too late, but not for the run (runs/late-attempt.ts). */
export function forgetRecorded(recorder: object): void {
  forgets.get(recorder)?.();
  progress.delete(recorder);
}

export function recordedProgress(recorder: object): StudioRecordedProgress {
  return progress.get(recorder) ?? { steps: [], checkpoints: [], indexed: 0 };
}

/** Whether the run index holds each of these checkpoints by now. */
export function holdsCheckpoints(
  { checkpoints, indexed }: StudioRecordedProgress,
  wanted: readonly AgentWorkflowCheckpoint[],
): boolean {
  return (
    indexed === checkpoints.length &&
    wanted.length === indexed &&
    wanted.every((checkpoint, at) => checkpoint.id === checkpoints[at]!.id)
  );
}
