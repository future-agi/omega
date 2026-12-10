// Who writes a Studio chat turn's input: one concern. The chat routes build it from the thread's runs (send.ts),
// including when a run rerun uses chat retry. A chat turn carries history as model messages, so a run start with
// that shape is refused with 400 unless the server built the input for this turn. This also covers experiment rows.

import { StudioProtocolError, studioChatTurnOf, type StudioChatTurnInput } from "@omega/studio-protocol";

/** The turn inputs the chat routes built for the run they are starting; nothing else is ever added. */
const written = new WeakSet<object>();

export const CLIENT_CHAT_TURN_REFUSED = "A run input cannot carry a Studio chat turn: the chat routes build its history. " +
  "Send the message to POST /studio/v1/threads/{threadId}/chat/messages, with no history";

/** Marks `input` as built by the server for the chat turn it starts. */
export function serverChatTurn(input: StudioChatTurnInput): StudioChatTurnInput {
  written.add(input);
  return input;
}

/** Refuses a run start whose input reads as a Studio chat turn the server did not build. */
export function assertServerChatTurn(input: unknown): void {
  if (studioChatTurnOf(input) === undefined) return;
  if (typeof input === "object" && input !== null && written.has(input)) return;
  throw new StudioProtocolError("invalid_request", CLIENT_CHAT_TURN_REFUSED, 400, { field: "input" });
}
