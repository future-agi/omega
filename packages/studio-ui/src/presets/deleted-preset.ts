// A run or a message whose saved agent was deleted meanwhile (another tab, a colleague): one concern. The refusal names it by the
// name that the page shows, and the list of agents is read again (presets/usePresets.ts), so the page shows what the next one goes with.

import { StudioClientError } from "@omega/studio-protocol/client";
import type { StudioConnection } from "../connection/connection.js";

/** Reads an entry's list of saved agents again and returns the name that it had for `presetId` until now. */
type Reread = (
  connection: StudioConnection,
  entryId: string,
  presetId: unknown,
) => string | undefined;
let reread: Reread | undefined;

/** Called once by the store of saved agents. */
export function onDeletedPreset(read: Reread): void {
  reread = read;
}

/** What such a refusal says; undefined for any other failure (a saved agent without the version asked for, too). */
export function deletedPresetWords(
  connection: StudioConnection,
  entryId: string,
  error: unknown,
): string | undefined {
  if (
    !(error instanceof StudioClientError) ||
    error.code !== "preset_not_found" ||
    error.details?.version !== undefined
  )
    return undefined;
  const name = reread?.(connection, entryId, error.details?.presetId);
  return `${name ?? "The saved agent you chose"} was deleted. Choose another agent, or send again with the one shown.`;
}
