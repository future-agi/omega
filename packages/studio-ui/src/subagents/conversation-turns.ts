// A conversation's turns for its Subagents panel (SubagentsView.tsx ConversationSubagentsDrawer): one concern, pure. The
// replies of the transcript shown, latest first, each named by its turn number and the start of what was asked.

import type { StudioChatMessage } from "@omega/studio-protocol/client";

export interface ConversationSubagentTurn {
  readonly runId: string;
  /** "Turn 2: And the second", the asking message cut to ASKED_CHARS. */
  readonly label: string;
  /** The reply's status: a turn that runs is followed. */
  readonly status: string;
}

/** How many characters of the asking message a turn's name keeps. */
const ASKED_CHARS = 60;
/** How many turns the panel reads, latest first. */
export const CONVERSATION_TURNS_READ = 20;

/** The transcript's replies, latest first (at most CONVERSATION_TURNS_READ), each with its turn number and what was asked. */
export function conversationSubagentTurns(messages: readonly StudioChatMessage[]): ConversationSubagentTurn[] {
  const turns: ConversationSubagentTurn[] = [];
  let asked = "";
  for (const message of messages) {
    if (message.role === "user") { asked = typeof message.text === "string" ? message.text.trim().replace(/\s+/g, " ") : ""; continue; }
    if (message.role !== "agent" || typeof message.runId !== "string" || message.runId === "") continue;
    if (turns.some((turn) => turn.runId === message.runId)) continue;
    const said = asked.length > ASKED_CHARS ? `${asked.slice(0, ASKED_CHARS).trimEnd()}…` : asked;
    turns.push({ runId: message.runId, label: said === "" ? `Turn ${turns.length + 1}` : `Turn ${turns.length + 1}: ${said}`, status: message.status });
    asked = "";
  }
  return turns.reverse().slice(0, CONVERSATION_TURNS_READ);
}
