/** Short sentences around the closed steps: what the input says while the agent works, and what is said once. */
import type { TuiPreferences } from "./preferences.js";
import { fit, oneLine } from "./step-words.js";
import type { CopyDelivery } from "./transcript-source.js";

/** The empty input while the agent works. Ctrl+S is named only when it reaches the running work. */
export function writeWhileItWorks(columns: number, reachesNow: boolean): string {
  if (columns < 76)
    return reachesNow
      ? "Enter sends it after this, Ctrl+S sends it now"
      : "Enter sends it when this is done";
  return `write here: Enter sends it when this is done${reachesNow ? ", Ctrl+S sends it now" : ""}`;
}

/** A message that waits until the agent is done: one row, also when the message has many lines. */
export function waitingRow(place: number, preview: string, width: number): string {
  return fit(`⏳ ${place}. ${oneLine(preview)}`, width);
}

/**
 * Up to 1.12.2 Ctrl+O saved `verbose: true` without saying that it stays. That value no longer opens the steps, and the
 * person hears it once, above the first closing row.
 */
export function stepsClosedNotice(
  saved: TuiPreferences,
  save: (patch: TuiPreferences) => boolean,
): string | undefined {
  if (saved.verbose !== true || saved.stepsOpen !== undefined || saved.stepsClosedSaid === true)
    return undefined;
  save({ stepsClosedSaid: true });
  return "Steps are one line now. Ctrl+O opens them, /verbose keeps them all open.";
}

export function copiedWords(delivery: CopyDelivery): string {
  return delivery === "none"
    ? "Not copied: this terminal has no clipboard Omega can reach."
    : "Copied.";
}
