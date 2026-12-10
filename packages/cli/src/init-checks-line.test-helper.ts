/**
 * The Checks line `omega init` prints after a passed framework check, worded from the first-run items init recorded:
 * the ready count of deploy checks, a note that they are needed only before a deploy while any is not ready, then
 * where the details are. Held apart from the implementation so tests pin the wording from the items themselves.
 */
export interface RecordedCheckItem {
  readonly status: string;
  readonly label: string;
}

export function expectedInitChecksLine(items: readonly RecordedCheckItem[]): string {
  const ready = items.filter((item) => item.status === "ready").length;
  const deployNote = ready < items.length ? " (needed only before you deploy, not to try the agent)" : "";
  return `Checks: ${ready} of ${items.length} deploy checks ready${deployNote}. Details: omega first-run status`;
}
