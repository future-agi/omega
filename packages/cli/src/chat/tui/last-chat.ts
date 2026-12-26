import { listLiveSessions } from "../live-sessions.js";
import type { ChatSessionSummary } from "../session-controls.js";
import { orderResumableSessions } from "../session-switch.js";
import { plainNameText } from "../terminal-text-sanitizer.js";
import { fit } from "./step-words.js";

/** What the start waits for the list of the folder's chats at the most: a disk that sleeps leaves the row empty. */
export const LAST_CHAT_WAIT_MS = 2_000;

const BEFORE = "Last chat: ",
  BEHIND = " · /resume";

/**
 * The chat this folder was left with, for one row at the start of a new one: the newest that somebody has written in, but none that is
 * open in another window right now. By the name it was given, or by its first message.
 */
export function lastChatName(
  chats: readonly ChatSessionSummary[],
  openNow: ReadonlySet<string>,
): string | undefined {
  for (const chat of orderResumableSessions(chats)) {
    if (chat.current || openNow.has(chat.id) || (chat.turns === 0 && chat.turnsUnknown !== true))
      continue;
    const name = plainNameText(chat.title ?? chat.firstMessage ?? "")
      .replace(/\s+/gu, " ")
      .trim();
    if (name !== "") return name;
  }
  return undefined;
}

/** `Last chat: What does this project do? · /resume`, at most `width` columns wide. The way back is never cut off. */
export function lastChatRow(name: string, width: number): string {
  return `${BEFORE}${fit(name, Math.max(8, width - BEFORE.length - BEHIND.length))}${BEHIND}`;
}

/** The chats that a window of this person has open now. */
export function chatsOpenNow(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  try {
    return new Set(listLiveSessions({ env, prune: false }).map(({ sessionId }) => sessionId));
  } catch {
    return new Set();
  }
}
