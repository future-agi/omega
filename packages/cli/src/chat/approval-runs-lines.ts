import type { CardYes } from "./types.js";

/** What a script on a card runs, and what has changed since it was allowed: the same lines on both cards, full screen and line. */
export function approvalRunsLines({ runs, changedFrom }: CardYes): readonly string[] {
  if (runs !== undefined && changedFrom !== undefined && changedFrom !== "")
    return [
      `What this runs has changed (${runs.file}):`,
      `before  ${changedFrom}`,
      `now     ${runs.text}`,
    ];
  return [
    ...(runs === undefined ? [] : [`runs: ${runs.text}   (${runs.file})`]),
    ...(changedFrom === undefined
      ? []
      : ["What it runs, or the settings it uses, has changed since your yes."]),
  ];
}
