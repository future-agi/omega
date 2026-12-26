import type { CardYes } from "./types.js";

/** What a command can touch on a computer where commands cannot be kept in the folder. */
export const REACHES_OUTSIDE = "It can read and change files outside this folder too.";

/** The last answer of such a card: this one time, or what the card says it covers. */
export const lastAnswer = ({ once }: CardYes): string => once ?? "only this time";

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

/** What the answer for the chat covers, with all that a person should have read before it, on both questions of the line chat. */
export const approvalSessionLine = ({ again = "", note, beware = [] }: CardYes): string =>
  [`yes, and ${again}.`, ...(note === undefined ? [] : [note]), ...beware]
    .join(" ")
    .replace("With 2 it", "With the yes for this chat it");

/** Why no answer covers it ahead. On a command that the person typed it is simply what the command does. */
export const approvalAlwaysLine = ({ always = "", warns, typed }: CardYes): string => {
  const why = warns === undefined ? always : `${warns}; ${always}`;
  return typed === true ? `${why.charAt(0).toUpperCase()}${why.slice(1)}.` : `Always asks: ${why}.`;
};

/**
 * What the screen takes of the card of a command or of a change to a file: its lines stay yes, no, and then the yes that covers more,
 * and a long change is read before it is allowed. The question about pages has an order of its own.
 */
export function withUsualLines(yes: CardYes, tool: string | undefined): CardYes {
  if (tool?.startsWith("web_") === true) return yes;
  const { chatFirst: _first, takesBack: _back, ...usual } = yes;
  return usual;
}
