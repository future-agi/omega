// A decision (an answer, an approval, Approve all) resumes the run: a caller whose list refuses running (caller-may.ts) is
// offered none. Its card says the run ability's one sentence once, in a line with this id; every decision button on it is
// off in the one refused look (aria-disabled, so it keeps focus), carries the sentence as its title and points at the line.

import { createContext, useContext } from "react";

export const DecisionRefusal = createContext<{ readonly reason: string; readonly line: string } | null>(null);

/** The id of a card's one refusal line. */
export const refusedLineId = (id: string): string => `decision-refused-${id}`;

/** A decision button's props: none while the caller may decide; else the refused look, its reason and the line it points at. */
export function refusedProps(refusal: { readonly reason: string; readonly line: string } | null): Record<string, string> {
  return refusal === null ? {} : { "aria-disabled": "true", title: refusal.reason, "aria-describedby": refusal.line, "data-refused": "true" };
}

export function useRefusedProps(): Record<string, string> {
  return refusedProps(useContext(DecisionRefusal));
}
