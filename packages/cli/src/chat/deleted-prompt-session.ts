/** What the prompt history must lose with a deleted session (tui/input-history-store.ts), read from the session before it is deleted. */
import type { DurableRunRecord, Message } from "@omega/core";
import { restoreTranscript } from "./session-controls.js";
import { isCompactionSummaryMessage } from "./transcript-turns.js";
import type { DeletedPromptSession } from "./tui/input-history-store.js";

/** The user's prompts in a transcript, and whether a compaction replaced older ones with a summary. */
export function transcriptPrompts(
  messages: readonly Message[],
): Pick<DeletedPromptSession, "prompts" | "compacted"> {
  return {
    prompts: messages
      .filter((message) => message.role === "user" && typeof message.content === "string")
      .map((message) => message.content as string)
      .filter((content) => content.length > 0),
    compacted: messages.some(isCompactionSummaryMessage),
  };
}

export function deletedPromptSession(record: DurableRunRecord, id: string): DeletedPromptSession {
  return {
    id,
    recordId: record.id,
    createdAt: record.createdAt,
    ...transcriptPrompts(restoreTranscript(record)),
  };
}
