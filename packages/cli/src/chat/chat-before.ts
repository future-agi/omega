import { isLoopbackHost } from "../connect/model-registry-overlay.js";
import { listLiveSessions } from "./live-sessions.js";
import { ON_THIS_COMPUTER } from "./places-of-words.js";
import type { ChatSessionSummary } from "./session-controls.js";
import { orderResumableSessions } from "./session-switch.js";
import type { WordsOfChats } from "./words-of-chats.js";

/**
 * What the model is told when the last chat of the folder ran somewhere else and is held back from it (words-of-chats.ts). Told nothing
 * at all, a model that is asked "What did we do here last time?" makes up a story from the files. It is told that there was a chat,
 * when, and on what kind of model: no title, no word of it, and no address of a server of the person's own.
 */

/** What a message waits for the list of the folder's chats at the most. */
const WAIT_MS = 1_000;

/** The chats that a window of this person has open now. */
export function chatsOpenNow(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  try {
    return new Set(listLiveSessions({ env, prune: false }).map(({ sessionId }) => sessionId));
  } catch {
    return new Set();
  }
}

/** The chats that this folder was left with, the newest first: somebody has written in them, and no window has them open. */
export function chatsLeftHere(
  chats: readonly ChatSessionSummary[],
  openNow: ReadonlySet<string>,
): ChatSessionSummary[] {
  return orderResumableSessions(chats).filter(
    (chat) =>
      !chat.current && !openNow.has(chat.id) && (chat.turns > 0 || chat.turnsUnknown === true),
  );
}

const two = (value: number): string => String(value).padStart(2, "0");

function modelAt(place: string | undefined): string {
  if (place === undefined || !place.startsWith("own:"))
    return place === ON_THIS_COMPUTER ? "a model on this computer" : "another model";
  const address = `http://${place.slice("own:".length)}`;
  return URL.canParse(address) && isLoopbackHost(new URL(address).hostname)
    ? "a model on this computer"
    : "a model on a server of the person's own";
}

/** The one line for the model. The time is the one on this person's clock. */
export function heldBackLine(
  chat: Pick<ChatSessionSummary, "createdAt" | "updatedAt">,
  place: string | undefined,
): string {
  const at = new Date(chat.updatedAt ?? chat.createdAt);
  const when = Number.isNaN(at.getTime())
    ? ""
    : `on ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} at ${two(at.getHours())}:${two(at.getMinutes())} `;
  return (
    `Last chat in this folder: it ran ${when}with ${modelAt(place)}. What is said there is not passed on to you, so you do not know what was said or done in it, and the files here do not tell you. ` +
    "Asked about it, say that, and that `/resume` opens it. Never make up what it was about."
  );
}

/** The line, chat after chat. It is worked out once for a chat and the place of its model, so that the requests of the chat begin alike. */
export class ChatBefore {
  private chat: string | undefined;
  private isNew = false;
  private place: string | undefined;
  private line: string | undefined;

  /** `isNew`: nothing was said in the chat before this message. A chat that is opened again has its own words, and is told nothing. */
  async lineFor(
    chat: string,
    isNew: boolean,
    words: Pick<WordsOfChats, "goesTo" | "admitsChat" | "placeOfChat">,
    env: NodeJS.ProcessEnv,
    list: () => Promise<readonly ChatSessionSummary[]>,
  ): Promise<string | undefined> {
    const place = words.goesTo();
    if (this.chat !== chat) {
      this.isNew = isNew;
      this.place = undefined;
    }
    if (this.chat === chat && this.place === place) return this.line;
    this.chat = chat;
    this.place = place;
    this.line = undefined;
    if (!this.isNew) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<readonly ChatSessionSummary[]>((resolve) => {
        timer = setTimeout(() => resolve([]), WAIT_MS);
      });
      const last = chatsLeftHere(await Promise.race([list(), late]), chatsOpenNow(env)).find(
        ({ id }) => id !== chat,
      );
      if (
        last !== undefined &&
        this.chat === chat &&
        this.place === place &&
        !words.admitsChat(last.id)
      )
        this.line = heldBackLine(last, words.placeOfChat(last.id));
    } catch {
      // A chat without this line is a chat as any other.
    } finally {
      clearTimeout(timer);
    }
    return this.line;
  }
}
