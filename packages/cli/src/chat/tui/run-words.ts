/** Short sentences around the closed steps: what the input says while the agent works, and what is said once. */
import { filesOfChat, howToOpen } from "./answer-files.js";
import type { TuiPreferences } from "./preferences.js";
import { fit, oneLine } from "./step-words.js";
import type { CopyDelivery } from "./transcript-source.js";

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

/** Under the first answer that names a file which opens with a click: how. Said once and never again. */
export function clickNotice(
  saved: TuiPreferences,
  save: (patch: TuiPreferences) => boolean,
  answer: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (saved.clickSaid === true) return undefined;
  const words = howToOpen(env);
  if (words === undefined || filesOfChat([{ role: "assistant", text: answer }]).files.length === 0)
    return undefined;
  save({ clickSaid: true });
  return words;
}

export function copiedWords(delivery: CopyDelivery): string {
  return delivery === "none"
    ? "Not copied: this terminal has no clipboard Omega can reach."
    : "Copied.";
}
