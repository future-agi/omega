import { chatsLeftHere } from "../chat-before.js";
import type { ChatSessionSummary } from "../session-controls.js";
import { plainNameText } from "../terminal-text-sanitizer.js";
import { fit } from "./step-words.js";
import { deriveTaskHeading, ownWordsOf, TASK_HEADING_MAX_CHARS } from "./terminal-title.js";

export { chatsOpenNow } from "../chat-before.js";

/** What the start waits for the list of the folder's chats at the most: a disk that sleeps leaves the row empty. */
export const LAST_CHAT_WAIT_MS = 2_000;

const BEFORE = "Last chat: ",
  BEHIND = " · /resume",
  NOT_FINISHED = "Not finished: ",
  OPENS = " · Enter opens it",
  GOES_ON = " · Enter goes on";
/** An Enter does what a row says only when the row has stood there for so long (ms): one that was typed ahead means something else. */
export const LAST_CHAT_READABLE_MS = 1_200;
/** An Enter that comes so soon (ms) after another one is the same key, held, or pressed twice: it does nothing of its own. */
export const SAME_ENTER_MS = 700;

export interface LastChat {
  readonly id: string;
  readonly name: string;
  /** Omega was closed in the middle of its last message. */
  readonly wasCutOff: boolean;
}

/**
 * The chat this folder was left with, for one row at the start of a new one: the newest that somebody has written in, but none that is
 * open in another window right now. By the name it was given (`/title`), or by the few words of its last message that the title of a
 * window would hold: one chat can hold a whole evening, and what was done last is what a person looks for. This row comes unasked, also
 * while somebody shares the screen. A chat of a greeting only is called by that greeting. "" where nothing of the messages can be shown.
 */
export function lastChatOf(
  chats: readonly ChatSessionSummary[],
  openNow: ReadonlySet<string>,
): LastChat | undefined {
  for (const chat of chatsLeftHere(chats, openNow)) {
    return named(chat);
  }
  return undefined;
}

/** The chat that was just opened, when its last message was left in the middle. */
export function leftInTheMiddle(chats: readonly ChatSessionSummary[], id: string): LastChat | undefined {
  const chat = chats.find((one) => one.id === id && one.wasCutOff === true);
  return chat === undefined ? undefined : named(chat);
}

function named(chat: ChatSessionSummary): LastChat {
  const given = plainNameText(chat.title ?? "").replace(/\s+/gu, " ").trim();
  const last = deriveTaskHeading(chat.lastMessage ?? "");
  const wasCutOff = chat.wasCutOff === true;
  const isNamed = given !== "" && given !== "?" && !(wasCutOff && last !== undefined);
  const first = chat.firstMessage ?? "";
  const name = isNamed ? fit(given, TASK_HEADING_MAX_CHARS) : (last ?? deriveTaskHeading(first) ?? plainNameText(ownWordsOf(first) ?? "").trim());
  return { id: chat.id, name, wasCutOff };
}

/** The last row of a chat that somebody wrote, the person or Omega. */
export const lastSpoken = (rows: readonly { readonly id: string; readonly role: string }[]): string | undefined =>
  rows.filter(({ role }) => role === "user" || role === "assistant").at(-1)?.id;

/**
 * `Last chat: What does this project do? · /resume`, or `Not finished: make a quiz page · Enter opens it`, at most `width` columns wide. The
 * way back is never cut off. In that chat (`isOpen`) it is "Enter goes on": to open a chat costs nothing, to go on does, so it takes an
 * Enter of its own.
 */
export function lastChatRow({ name, wasCutOff }: Omit<LastChat, "id">, width: number, isOpen = false): string {
  const enter = isOpen ? GOES_ON : OPENS;
  const [before, behind] = wasCutOff ? [NOT_FINISHED, enter] : [BEFORE, BEHIND];
  if (name === "") return wasCutOff ? `Your last message is not finished${enter}` : `Your last chat${BEHIND}`;
  return `${before}${fit(name, Math.max(8, width - before.length - behind.length))}${behind}`;
}
