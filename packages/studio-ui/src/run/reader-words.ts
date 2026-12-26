// How the page names its reader: one concern. The person at omega dev is "you": a question waits for you, you approved it, it is
// your input. Who opened a shared link can only look and did none of it, so there the page says that an answer is missing and
// names the owner, and nobody goes looking for a button that is not theirs. The connection sets it with the server's first answer
// (connection.ts, as it sets the account), before anything of the project is read, so every list, step and call of one page says the same.

let looksOnly = false;

/** Told by the connection, from the server's info: whether this page was opened by a shared link. */
export function setLooksOnly(on: boolean): void {
  looksOnly = on;
}

/** Whether this page's reader can only look. */
export function onlyLooks(): boolean {
  return looksOnly;
}

/** Whom a question waits for, for the words after "waiting for": "you", or "an answer" to who can only look. */
export function awaited(): string {
  return looksOnly ? "an answer" : "you";
}

/** "Waiting for you", or "Waiting for an answer" to who can only look. */
export function waitingWords(): string {
  return `Waiting for ${awaited()}`;
}

/** What a step that asked and went on reads as: "Asked you", or "Asked a person" to who can only look. */
export function askedWords(): string {
  return looksOnly ? "Asked a person" : "Asked you";
}

/** The person at omega dev, who decides, stops and edits: "you", or "the owner" to who can only look. */
export function owner(): string {
  return looksOnly ? "the owner" : "you";
}

/** The same at the start of a sentence, or alone: "You", or "The owner". */
export function ownerFirst(): string {
  return looksOnly ? "The owner" : "You";
}
