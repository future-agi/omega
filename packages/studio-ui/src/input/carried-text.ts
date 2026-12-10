// Text a person typed on Home's agent card and then carried into the agent's conversation by Open (one concern): held for
// that agent until its composer is drawn, given once, and forgotten. Page lifetime only.

const carried = new Map<string, string>();

/** Holds `text` for `entryId`'s composer; blank text carries nothing. */
export function carryText(entryId: string, text: string): void {
  if (text.trim() === "") carried.delete(entryId); else carried.set(entryId, text);
}

/** The text carried for `entryId`, once. */
export function takeCarried(entryId: string): string | undefined {
  const text = carried.get(entryId);
  carried.delete(entryId);
  return text;
}
