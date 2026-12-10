// The honest line for a run that stopped with no checkpoint because it saved them only at its end (durability
// `exit`): it cannot be continued, only run again. Shown under the turn's run line in the story (and in the run bar of
// the task tree and society screens), after the event that caused it.

import type { ReactElement } from "react";
import type { StudioRunView } from "@omega/studio-protocol/client";
import type { RunModel } from "../run/run-model.js";

/** A run cut off (interrupted) that saved its checkpoints only at its end and so saved none: nothing to continue from. */
export function noCheckpointsSaved(view: StudioRunView | undefined): boolean {
  return view !== undefined && view.status === "interrupted" && view.policy?.durability === "exit" && view.checkpoints.length === 0;
}

export function NoCheckpointsNote({ run, view }: { readonly run?: RunModel | undefined; readonly view?: StudioRunView | undefined }): ReactElement | null {
  if (!noCheckpointsSaved(view ?? run?.view)) return null;
  return <span className="no-checkpoints" data-testid="no-checkpoints">No steps were kept (kept only when a turn stops)</span>;
}
