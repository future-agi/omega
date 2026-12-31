// The input a turn shows: one concern, pure.

import type { StudioRunView } from "@omega/studio-protocol/client";

/**
 * The input a turn shows: the run's input step. A fork that edited that step shows the edited input (its output), not
 * the one the fork started from; so does a fork that took the step over from the run it came from (a fork of a fork
 * whose parent edited it), since the step's output is the input its later steps ran with. An agent of another framework or in
 * its own process has no input step: what was asked is what its first step was given.
 */
export function shownInput(view: StudioRunView | undefined): unknown {
  const record = view?.steps.find((step) => step.kind === "input");
  if (view === undefined) return undefined;
  if (record === undefined) return view.steps.find((step) => step.kind === "agent" && step.superstep === 0)?.input;
  return ranInput(view)?.value ?? record.input;
}

/**
 * The input a fork's input step passed on when that is its output rather than its input: the fork edited the step, or
 * took it over as it was from its parent (which may have edited it, or taken it from its own). Undefined otherwise.
 */
export function ranInput(view: Pick<StudioRunView, "steps" | "lineage"> | undefined): { readonly value: unknown } | undefined {
  const record = view?.steps?.find((step) => step.kind === "input");
  const lineage = view?.lineage;
  if (record === undefined || lineage === undefined || lineage.relation === "copy") return undefined;
  const carried = lineage.editedNodeIds.includes(record.nodeId) || lineage.inheritedNodeIds?.includes(record.nodeId) === true;
  return carried && record.output !== undefined && record.output !== null ? { value: record.output } : undefined;
}
