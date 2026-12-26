import type { CardYes } from "./types.js";

/** What a command can touch on a computer where commands cannot be kept in the folder. */
export const REACHES_OUTSIDE = "It can read and change files outside this folder too.";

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

/** Why no answer covers it ahead. On a command that the person typed it is simply what the command does. */
export const approvalAlwaysLine = ({ always = "", typed }: CardYes): string =>
  typed === true
    ? `${always.charAt(0).toUpperCase()}${always.slice(1)}.`
    : `Always asks: ${always}.`;
