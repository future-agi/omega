// A refusal in words: one concern. A 403 from omega serve carries the reason the project's authorization handler gave
// ("A scoped caller cannot change the entry's default assistant."); the page repeats it as a sentence, then says what it means.

import { StudioClientError } from "@omega/studio-protocol/client";

/** Whether the server refused the request for lack of permission (403). */
export function isForbidden(error: unknown): boolean {
  return error instanceof StudioClientError && error.status === 403;
}

/** The server's reason for a 403 as one sentence ("Prices are read-only for you."), or "" when it gave none. */
export function forbiddenReason(error: unknown): string {
  if (!isForbidden(error)) return "";
  const said = (error as Error).message.trim();
  if (said === "") return "";
  const sentence = said.charAt(0).toUpperCase() + said.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}
