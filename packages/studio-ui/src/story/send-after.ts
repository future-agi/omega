// The reply a message sent from Graph follows: one concern, pure. As in Chat (chat-model.ts sendAfter), a message
// continues the branch shown, after its newest chat reply. A turn is a chat reply when its run went as a chat message
// (chat-turn.ts), or was started with one user message (the server's studioChatGraphMessageOf); any other Graph run is no
// reply to follow.

import { chatTurnMessage } from "../chat/chat-turn.js";

function isGraphMessage(input: unknown): boolean {
  const text = typeof input === "object" && input !== null && !Array.isArray(input) && Object.keys(input).length === 1 ? (input as Record<string, unknown>).message : input;
  return typeof text === "string" && text.trim() !== "";
}

/**
 * The newest chat reply among the shown turns (oldest first): its run id; null when the branch has none (the message
 * starts at the top); undefined while a turn after it is unread or nothing is shown yet (the server follows its newest reply).
 */
export function shownChatLeaf(shown: readonly string[], inputOf: (runId: string) => { readonly read: boolean; readonly input: unknown }): string | null | undefined {
  if (shown.length === 0) return undefined;
  for (let at = shown.length - 1; at >= 0; at -= 1) {
    const runId = shown[at]!;
    const { read, input } = inputOf(runId);
    if (!read) return undefined;
    if (chatTurnMessage(input) !== undefined || isGraphMessage(input)) return runId;
  }
  return null;
}
