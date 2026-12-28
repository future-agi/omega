// A run an agent entry's Chat started (studio-protocol chat.ts StudioChatTurnInput: the message, the history the agent
// was given, and where the turn sits, `chat.turn` and `chat.after`) as the conversation story shows it: one concern,
// pure. On the one build an agent's Graph is the story's page, so a chat turn reads as the message the person sent,
// never as its fields (calm rule 9: no ids in a default view), and it is never offered to send again as it was: its
// place in the chat (an id) belongs to the turn it was, so a run sent with it would claim that turn.

/** The message of a run input that is a chat turn; undefined for any other input. */
export function chatTurnMessage(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const { message, history, chat } = input as Record<string, unknown>;
  if (typeof message !== "string" || !Array.isArray(history) || typeof chat !== "object" || chat === null) return undefined;
  const { turn, after } = chat as Record<string, unknown>;
  return typeof turn === "string" && turn !== "" && (after === null || typeof after === "string") ? message : undefined;
}

/** Where a run input that is a chat turn stands: its turn, and the reply it follows; undefined for any other input. */
export function chatPlace(input: unknown): { readonly turn: string; readonly after: string | null } | undefined {
  if (chatTurnMessage(input) === undefined) return undefined;
  const { turn, after } = (input as { readonly chat: { readonly turn: string; readonly after: string | null } }).chat;
  return { turn, after };
}

/** The chat turn id (`chat.turn`) of a run input that is a chat turn; undefined for any other input. A retry keeps it. */
export function chatTurnId(input: unknown): string | undefined {
  return chatTurnMessage(input) === undefined ? undefined : ((input as { readonly chat: { readonly turn: string } }).chat.turn);
}
