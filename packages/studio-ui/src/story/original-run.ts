// A fork's way back to its turn as asked, one concern: the run of the turn's first version when the version shown is a
// fork, else nothing (the original itself, and a replay, which changed nothing, have no "Back to original"). The turn's
// branch switcher and the map's head (a phone shows one view at a time) offer the same button from it.

import type { Turn, TurnVersion } from "./turn-model.js";

export function originalRunOf(turn: Turn, version: TurnVersion): string | undefined {
  if (version.relation !== "fork") return undefined;
  const original = turn.versions.find((item) => item.relation === "as-written");
  return original === undefined || original.runId === version.runId ? undefined : original.runId;
}
