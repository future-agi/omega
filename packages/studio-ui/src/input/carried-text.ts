// Text a person typed on Home's agent card and then carried into the agent's conversation by Open (one concern): held for
// that agent until its composer is drawn, given once, and forgotten. Page lifetime only. Every composer an agent can open
// with takes it: Chat's (chat/Composer.tsx) and the workspace's (input/Composer.tsx), whatever its mode.

import type { JsonValue } from "@omega/studio-protocol";

export interface Carried {
  readonly text: string;
  /** The run's input the card would have sent for the text: what a form or a JSON box shows of it. */
  readonly input: JsonValue;
}

const carried = new Map<string, Carried>();

/** Holds `text` for `entryId`'s composer; blank text carries nothing. */
export function carryText(entryId: string, text: string, input: JsonValue = text): void {
  if (text.trim() === "") carried.delete(entryId); else carried.set(entryId, { text, input });
}

/** The text carried for `entryId`, once. */
export function takeCarried(entryId: string): Carried | undefined {
  const text = carried.get(entryId);
  carried.delete(entryId);
  return text;
}
