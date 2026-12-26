import { listLiveSessions } from "../live-sessions.js";
import type { ChatSessionSummary } from "../session-controls.js";
import { orderResumableSessions } from "../session-switch.js";
import { plainNameText } from "../terminal-text-sanitizer.js";
import { fit } from "./step-words.js";
import { deriveTaskHeading, TASK_HEADING_MAX_CHARS } from "./terminal-title.js";

/** What the start waits for the list of the folder's chats at the most: a disk that sleeps leaves the row empty. */
export const LAST_CHAT_WAIT_MS = 2_000;

const BEFORE = "Last chat: ",
  BEHIND = " · /resume";

/**
 * The chat this folder was left with, for one row at the start of a new one: the newest that somebody has written in, but none that is
 * open in another window right now. By the name it was given (`/title`), or by the few words of its first message that the title of the
 * window would hold: this row comes unasked, also while somebody shares the screen. "" where nothing of the message can be shown.
 */
export function lastChatName(
  chats: readonly ChatSessionSummary[],
  openNow: ReadonlySet<string>,
): string | undefined {
  for (const chat of orderResumableSessions(chats)) {
    if (chat.current || openNow.has(chat.id) || (chat.turns === 0 && chat.turnsUnknown !== true)) continue;
    const given = plainNameText(chat.title ?? "").replace(/\s+/gu, " ").trim();
    return given !== "" && given !== "?" ? fit(given, TASK_HEADING_MAX_CHARS) : (deriveTaskHeading(chat.firstMessage ?? "") ?? "");
  }
  return undefined;
}

/** `Last chat: What does this project do? · /resume`, at most `width` columns wide. The way back is never cut off. */
export function lastChatRow(name: string, width: number): string {
  if (name === "") return `${BEFORE}/resume`;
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
