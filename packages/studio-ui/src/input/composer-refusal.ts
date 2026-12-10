// Why a composer (Chat's message box, the story's Run composer, the ask box on a Home agent card) takes no message from THIS
// caller, from the same list as every other refused control (caller-may.ts). A caller the list refuses running is told so in
// the run ability's one sentence, the same one Edit, Retry, Run settings and the pause points carry; a caller who may run but
// not start conversations hears that reason where the send would start one. Composers load with the page, so this stays a few lines.

import type { StudioInfo } from "@omega/studio-protocol/client";
import { CALLER_REFUSED_REASON, refusedReason, useCallerRefusal } from "../connection/caller-may.js";

/** The line a composer says, on its own line, when the caller's role may not run its agent: the run ability's one sentence. */
export const COMPOSER_REFUSED_WORDS = CALLER_REFUSED_REASON.run;

/** `null` when the composer's send is allowed (or undecided); else the one reason it is off. */
export function useComposerRefusal(startsConversation: boolean): string | null {
  const run = useCallerRefusal("run");
  const start = useCallerRefusal("threads:create");
  return run ?? (startsConversation ? start : null);
}

/**
 * The same decision from the info a component already holds (`useConnection().connection.info`): for a run control that reads
 * the connection itself (Fork from here, the map's pause points), so it needs no second hook on the connection.
 */
export function composerRefusal(info: StudioInfo | undefined, startsConversation: boolean): string | null {
  return refusedReason(info, "run") ?? (startsConversation ? refusedReason(info, "threads:create") : null);
}
