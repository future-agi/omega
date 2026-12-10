// Opens the Compare checkpoints drawer on two given checkpoints: the pair goes in the address (the drawer reads it
// there), then the drawer is asked for on the first run.

import { openStudioDrawer } from "../interrupts/drawer-events.js";
import type { CheckpointPair } from "../router/routes.js";
import { writeLink } from "./write-link.js";

export function openCompare(pair: CheckpointPair): void {
  writeLink(pair);
  openStudioDrawer("compare-checkpoints", undefined, pair.left.runId);
}
