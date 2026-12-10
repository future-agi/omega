// What a fork's edit changed, read from the two runs (the fork and the run it came from): the edited steps' output
// fields and shared state channels (stateChanges), else, for a fork from the start, the input fields that differ.
// Feeds the fork's one name (fork-name.ts), so the switcher and the comparison name it alike.

import type { StudioRunView } from "@omega/studio-protocol/client";
import type { ForkEdit } from "./fork-name.js";
import { forkPoints, stateChanges } from "./StateChanged.js";
import { isRecord, own } from "../util/shared-guards.js";

type Run = Pick<StudioRunView, "lineage" | "checkpoints"> & Partial<Pick<StudioRunView, "steps">>;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// The run's input: its input step's, else, only for a fork from the start, its first step's (which then took the input).
function inputOf(run: Partial<Pick<StudioRunView, "steps">>, fromStart: boolean): unknown {
  const steps = Array.isArray(run.steps) ? run.steps : [];
  return (steps.find((step) => step.nodeId === "input") ?? (fromStart ? steps[0] : undefined))?.input;
}

/** True only when both points were read and the fork's state at its step is the parent's, with no input changed. */
export function forkUnchanged(child: Run | undefined, parent: Run | undefined): boolean {
  if (child?.lineage?.relation !== "fork" || parent === undefined) return false;
  const points = forkPoints({ ...child, checkpoints: Array.isArray(child.checkpoints) ? child.checkpoints : [] },
    { checkpoints: Array.isArray(parent.checkpoints) ? parent.checkpoints : [] });
  return points !== undefined && same(points.before.state, points.after.state) && forkEdits(child, parent).length === 0;
}

export function forkEdits(child: Run | undefined, parent: Run | undefined): ForkEdit[] {
  if (child === undefined || parent === undefined || child.lineage === undefined || child.lineage.relation !== "fork") return [];
  const changes = stateChanges({ ...child, checkpoints: Array.isArray(child.checkpoints) ? child.checkpoints : [] },
    { checkpoints: Array.isArray(parent.checkpoints) ? parent.checkpoints : [] });
  if (changes.length > 0) return changes.map(({ key, value }) => ({ key, value }));
  const fromStart = !Object.hasOwn(child.lineage, "parentStep") || child.lineage.parentStep === null || child.lineage.parentStep === 0;
  const before = inputOf(parent, fromStart), after = inputOf(child, fromStart);
  if (before === undefined || after === undefined || same(before, after)) return [];
  if (!isRecord(before) || !isRecord(after)) return [{ key: "input", value: after }];
  return [...new Set([...Object.keys(after), ...Object.keys(before)])].filter((key) => !same(own(before, key), own(after, key)))
    .map((key) => ({ key: `input.${key}`, value: own(after, key) }));
}
