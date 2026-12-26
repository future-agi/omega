/**
 * What a person reads about the free web search, which needs no key: that a search waits for its turn, a short row for each
 * one that gave no answer, and one sentence with what helps, once in a chat. What the site answered stays in the result,
 * for `/verbose`.
 */
import { omegaDocsUrl } from "../docs-urls.js";
import { ownField } from "../own-fields.js";
import { oldestToolWait, startToolWait } from "./tool-wait.js";

/** What core says when a search waits for its turn (free-search-turns.ts). */
const WAITS = "waiting for the free web search";
/** The running row in that time; the shorter ones for a narrow window. */
export const WHY_SEARCH_WAITS: readonly string[] = [
  "Waiting: the free web search allows few at once, it goes on by itself",
  "Waiting for its turn, it goes on by itself",
  "Waiting, it goes on by itself",
];

/** Since when a search waits for its turn; undefined when none does. */
export function freeSearchWaitsSince(): number | undefined {
  const wait = oldestToolWait();
  return wait?.what === WAITS ? wait.since : undefined;
}

/** The outcome on the row of such a search. */
export const NO_SEARCH_ANSWER = "no answer";

const HELP = "help/troubleshooting/tools-and-mcp#the-free-web-search-does-not-answer";
const WITH_A_KEY = `With a search key of your own it works: ${omegaDocsUrl(HELP)}`;
const SENTENCES: ReadonlyMap<unknown, string> = new Map([
  [
    "free_search_refused",
    `The free web search does not work from this computer or its network. ${WITH_A_KEY}`,
  ],
  [
    "free_search_blocked",
    `The free web search answers no more questions from here for some minutes. ${WITH_A_KEY}`,
  ],
  [
    "free_search_too_many",
    `The free web search allows few searches at once, so Omega left some out. ${WITH_A_KEY}`,
  ],
  [
    "free_search_no_answer",
    `The free web search does not answer right now. Try again in a minute. ${WITH_A_KEY}`,
  ],
]);

/** The sentence for a result of `web_search`; undefined when it searched, or failed at a provider that somebody chose. */
function sentenceOf(tool: string, content: unknown): string | undefined {
  if (tool !== "web_search" || typeof content !== "object" || content === null) return undefined;
  return ownField(content, "ok") === false ? SENTENCES.get(ownField(content, "reason")) : undefined;
}

export function freeSearchGaveNoAnswer(tool: string, content: unknown): boolean {
  return sentenceOf(tool, content) !== undefined;
}

const told = new WeakSet<object>();

/** The sentence, the first time in `chat`: any object that lasts as long as the chat does. */
export function freeSearchNoticeOnce(
  chat: object,
  tool: string,
  content: unknown,
): string | undefined {
  const sentence = sentenceOf(tool, content);
  if (sentence === undefined || told.has(chat)) return undefined;
  told.add(chat);
  return sentence;
}

/** Core asks for this function when a free search waits for its turn (free-search-turns.ts). */
export function showFreeSearchWaits(): void {
  Object.defineProperty(globalThis, Symbol.for("omega.free-search.wait-shown"), {
    value: startToolWait,
    configurable: true,
  });
}
