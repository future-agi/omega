// What the settings sheet says when the server refuses a change: one concern. A 403 is a permission this server has not
// given the caller (a scoped caller, or no `assistants:update`), a 404 is a setting outside the caller's scope or gone; both
// get a sentence that says what happened and that nothing changed, not the server's raw line and not "Try again".
//
// Where the server named this caller's list (info.caller.may), a 403 is said in the page's one voice for a refusal, the same
// line a control the list turns off carries ("Your role can't edit assistants", the server's reason after it when the list
// had allowed it: caller-may.ts refusedOnAttempt); a 403 for a read no ability names is the server's refusal. Only where the
// server named no list (omega dev, a caller with none) is there no role to speak of, and the sentence below says it.

import { StudioClientError, type StudioCallerAbility, type StudioInfo } from "@omega/studio-protocol/client";
import { refusedOnAttempt, serverRefusedWords } from "../connection/caller-may.js";
import { forbiddenReason, isForbidden } from "../connection/refusal.js";

/** Why `doing` (for example "Using an assistant for every new turn") did not happen, in one plain sentence. */
export function refusalWords(error: unknown, doing: string): string {
  const status = error instanceof StudioClientError ? error.status : undefined;
  if (isForbidden(error)) return `${forbiddenReason(error)} ${doing} needs the operator's permission on this server; nothing was changed.`.trimStart();
  if (status === 404) return "That agent is not available to you, or it was removed. The list was read again.";
  return error instanceof Error ? error.message : String(error);
}

/**
 * A 403 on an assistant action (`ability`: the write it is; undefined for a read), in the role's voice where the server named this
 * caller's list; undefined for any other failure, and where there is no list (the caller then says it with refusalWords).
 */
export function roleRefusalWords(error: unknown, ability: StudioCallerAbility | undefined, info: StudioInfo | undefined): string | undefined {
  if (info?.caller?.may === undefined) return undefined;
  return ability === undefined ? serverRefusedWords(error) : refusedOnAttempt(error, ability, info);
}
