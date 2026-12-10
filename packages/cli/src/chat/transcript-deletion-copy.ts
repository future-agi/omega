/**
 * transcript-deletion-copy — the ONE place that says what clears a view and what deletes a record.
 *
 * THE DEFECT THIS OWNS (OMEGA-QA-045 / QA-0267, P0). The privacy screen listed
 * `Sessions & transcripts  .omega/  — chat history you can /clear`. A user following that instruction
 * to remove a sensitive transcript ran `/clear`, was told "transcript cleared — the conversation
 * continues", and `/history` then returned every message, planted secret included. The privacy screen
 * named a screen-clearing command as the deletion flow for stored chat history. Nothing was deleted
 * and the user had every reason to believe it was — the worst shape a privacy claim can take.
 *
 * THE RULE. Three verbs, three different effects, and no surface may describe one in the other's
 * words. `/clear` clears the VIEW. `/new` starts a fresh conversation and keeps the old record.
 * `/delete confirm` is the only verb that removes the stored transcript (it empties the record,
 * persists the emptied transcript and stamps `deletedAt` — see `session-lifecycle-surface.ts`).
 *
 * Every surface that mentions any of the three imports its wording from here, so the privacy screen,
 * the TUI `/clear` receipt and line mode's `/clear` receipt cannot drift apart again. Pure strings.
 */

/** The verb that actually removes a stored transcript. Named once so no surface can invent another. */
export const TRANSCRIPT_DELETE_COMMAND = "/delete confirm" as const;

/** Where transcripts live on disk, for the operator who would rather remove the file themselves. */
export const TRANSCRIPT_STORE_RELATIVE_PATH = ".omega/" as const;

/**
 * The privacy screen's line for stored sessions. It names the real deletion verb, and states in the
 * same breath what `/clear` does NOT do — the pairing is the whole point, since the old line's only
 * error was offering the wrong verb with no way to notice.
 */
export function privacyTranscriptStorageLine(): string {
  return (
    `Sessions & transcripts   ${TRANSCRIPT_STORE_RELATIVE_PATH}  — ` +
    `${TRANSCRIPT_DELETE_COMMAND} removes this session's stored transcript (/clear only clears the view)`
  );
}

/**
 * The receipt `/clear` prints. It says what was cleared, states plainly that the stored transcript is
 * untouched, and names the verb that would remove it. A user who reads this receipt cannot come away
 * believing history was deleted, which is exactly what the old wording allowed.
 */
export function clearViewOnlyReceipt(): string {
  return (
    "transcript view cleared — the conversation continues and the stored transcript is unchanged. " +
    `${TRANSCRIPT_DELETE_COMMAND} deletes it; /new starts a fresh chat and keeps this one.`
  );
}

/**
 * The scope note appended to line mode's `/clear` receipt. Same three facts, shaped for a surface that
 * already prints its own outcome line above it.
 */
export function clearScopeNote(): string {
  return (
    `scope: the view and this session's in-memory context. The stored transcript is not deleted — ` +
    `${TRANSCRIPT_DELETE_COMMAND} does that.`
  );
}
