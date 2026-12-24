import { ORGANIZED_COMPACTION_PINNED_METADATA_KEY, type Message } from "@omega/core";
import { withCaveatsForModel } from "./answer-caveat.js";
import { isCompactionSummaryMessage } from "./transcript-turns.js";
import { withUnansweredNotes } from "./unanswered-message.js";

/**
 * The conversation as a chat turn sends it: caveats spelled out, a message without an answer marked as one, and the newest
 * `/compact` summary pinned. When a chat outgrows its budget, the context manager leaves out the oldest messages first and
 * keeps a pinned one. The summary is the oldest message there is, and all that is left of the turns it covers. Its mark
 * keeps it through a fresh start of the run. All of this is set here for the request, not saved.
 */
export function modelHistory(history: readonly Message[]): Message[] {
  const messages = withCaveatsForModel(withUnansweredNotes(history));
  const newest = messages.map(isCompactionSummaryMessage).lastIndexOf(true);
  if (newest >= 0) {
    const summary = messages[newest]!;
    messages[newest] = {
      ...summary,
      metadata: {
        ...(summary.metadata ?? {}),
        omegaSyntheticTurn: "compact-summary",
        [ORGANIZED_COMPACTION_PINNED_METADATA_KEY]: true,
      },
    };
  }
  return messages;
}
