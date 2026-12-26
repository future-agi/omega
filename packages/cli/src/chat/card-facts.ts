/**
 * What an approval card has to know about the chat so far: which web addresses a search, the person or a page named,
 * whether something of the person's was read, and which calls came in the same reply. Kept in memory only.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { Message, RuntimeMiddleware, ToolCall, ToolResult } from "@omega/core";
import { ownField, regExpExec, regExpMatch, regExpReplace, regExpTest } from "../own-fields.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { bringsNetText } from "./net-text.js";
import { bringsTextAlong, holdsTextOfOthers, isOfTheFolder } from "./own-text.js";
import { pageOfResult, type SeenPage } from "./page-on-card.js";
import { ChatLines, heldNames, plain } from "./request-lines.js";
import { bringsOutsideText, isSettledResultsRow } from "./settled-lane-results.js";
import { typedWords } from "./steer-delivery.js";
import { addressHoldsSecret } from "./web-fetch-egress-gate.js";
import { contentToText } from "./utils.js";
import { inOwnNetwork } from "./yes-kinds.js";

/**
 * Sites with documentation and packages. What stands in their addresses is seen by the site alone, not by whoever wrote
 * a page Omega has read.
 */
const REFERENCE_SITES =
  /^(?:react\.dev|vuejs\.org|nextjs\.org|nodejs\.org|docs\.python\.org|pypi\.org|(?:www\.)?npmjs\.com|developer\.mozilla\.org|docs\.rs|doc\.rust-lang\.org|crates\.io|go\.dev|pkg\.go\.dev|kotlinlang\.org|docs\.oracle\.com|learn\.microsoft\.com|kubernetes\.io|www\.postgresql\.org|[a-z]{2,3}\.wikipedia\.org)$/u;
const ADDRESS = /https?:\/\/[^\s"'<>`\\)\]}]+/giu;
/** `apple.com/shop` as a person types it. */
const TYPED_ADDRESS = /(?<![\w@./-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s"'<>`)\]}]*)?/giu;
/** How many links of one site are opened for one question before Omega asks: a page can offer a link for each letter. */
const LINKS_OF_ONE_SITE = 10;
/** The same for all sites together. */
const LINKS_OF_ONE_QUESTION = 20;
/** The same under the answer for the chat, before anything of the person's was read: then one more yes counts for as many again. */
const PAGES_OF_ONE_ANSWER = 40;
/** How many more there are for each helper that works for the question. */
const PAGES_OF_ONE_HELPER = 20;
/** However many helpers there are. */
const MOST_PAGES = 1_000;
/** An address that nobody named and that is longer than this can hold a whole text. */
const LONGEST_ADDRESS = 300;
/** What stands between the digits of a card, a telephone number or a date. */
const BETWEEN_DIGITS = /(?<=\d)[\s.\-_/+]{1,3}(?=\d)/gu;
/** Words in a row that show that a search repeats what was read. */
const REPEATED_WORDS = 5;
/** Words in a row out of what the person typed that show that an address repeats it. */
const TYPED_WORDS = 7;
/** Its lengths have an end, and it begins at the beginning of a word: a pasted line can have a million signs. */
const EMAIL =
  /(?<![^\s@<>"'(),;:])[^\s@<>"'(),;:]{1,64}@[^\s@<>"'(),;:]{1,190}\.[^\s@<>"'(),;:]{1,63}/gu;
/** What stands around a word and is no part of it. A `!` at its end can be. */
const BEFORE_WORD = "(\"'`<[";
const BEHIND_WORD = ".,?;:)\"'`>]";
const HOLDS_TYPED = "it made up this address, and something that you typed is in it";
const HOLDS_NAME =
  "it made up this address, and the name of one of your folders or servers is in it";
/**
 * Results that hold nothing of the person's: the web, Omega's own lists, receipts of changes, and the words of helpers in this
 * chat, whose own calls were noted when they came.
 */
const NOTHING_OF_THE_PERSON =
  /^(?:web_search|web_fetch|web_fetch_many|video_transcript|tool_search|file_write|edit_file|file_move|file_delete|.*_status|plan_task_tree|remember|load_skill|delegate_to_society|wide_research|ask_member|delegate_to_member)$/u;
/** The tools whose result is the work of helpers. */
const HELPERS_CAME_BACK = /^(?:delegate_to_society|wide_research|ask_member|delegate_to_member)$/u;
/** The headings under which Omega puts what it remembers about the person into a request. */
const REMEMBERED = /Memory context[ :(]|Known facts about the user/u;
/** A message or an answer of this session among them, as the memory writes such a line (renderLegacyContextPack in @omega/memory). */
const TURN_OF_SESSION =
  /^- \[mem:[^\]\s]+\] \[session\] score=\S+ reason=session tags:conversation written=(\S+) /u;

/** What Omega notes behind a message for which tools ran (living-memory-bridge.ts): the message and the names of the tools. */
const NOTE_OF_WORK =
  /^- \[mem:[^\]\s]+\] \[(?:workspace|user)\] score=\S+ reason=\S+ tags:episode,\S+ written=\S+ Task \[[^\]]*\]: (.*?)(?: \| tools=\S*)?$/u;
/** A line in the list of earlier work that goes along with a message (trajectdb-bridge.ts). */
const LINE_OF_EARLIER_WORK = /^- \[[\w-]+\|[\w:-]+\|(?:ws|other)\] (.*?)(?: tools=\[[^\]]*\])?$/u;
/** Such a line has more in it than a message: a file, a lesson, or it was cut. */
const MORE_THAN_MESSAGE = / (?:\| files=|\| lesson: |files=\[|lesson=")|…$/u;
/** How much of a message those two keep. */
const KEPT_OF_MESSAGE = [160, 140] as const;
const SHORTEST_CUT = 139;

/** The message in such a line, when it holds nothing else. */
function messageIn(pattern: RegExp, line: string): string | undefined {
  const message = regExpExec(pattern, line)?.[1]?.trim();
  return message === "" || regExpTest(MORE_THAN_MESSAGE, line) ? undefined : message;
}

/**
 * Whether something is remembered here that nobody knows the person to have typed: Omega keeps things of a chat by itself, and a
 * page read in that chat can have led to them. A turn of this chat is known, and the note behind a message without a lesson: it
 * holds what the person sent, the names of tools, and names of files. A name with a blank in it can be a sentence.
 */
const NAMES_ONLY = String.raw`[\w./@+,-]{0,400}`;
const EARLIER_WORK = new RegExp(
  `^- \\[[\\w-]+\\|[\\w:-]+\\|(?:ws|other)\\] (?:(?! (?:files|tools)=\\[| lesson=").)*(?: tools=\\[${NAMES_ONLY}\\])?(?: files=\\[${NAMES_ONLY}\\])?$`,
  "u",
);
const PLAIN_NOTE = new RegExp(
  `^- \\[mem:[^\\]\\s]+\\] \\[(?:workspace|user)\\] score=\\S+ reason=\\S+ tags:episode,\\S+ written=\\S+ Task \\[[^\\]]*\\]: [^|]*(?: \\| files=${NAMES_ONLY})?(?: \\| tools=${NAMES_ONLY})?$`,
  "u",
);
const remembersMore = (text: string, since: number): boolean =>
  regExpTest(/Known facts about the user/u, text) ||
  text.split("\n").some((line) => {
    if (regExpTest(/^- \[[\w-]+\|[\w:-]+\|(?:ws|other)\] /u, line))
      return !regExpTest(EARLIER_WORK, line);
    if (!line.startsWith("- [mem:")) return false;
    const written = regExpExec(TURN_OF_SESSION, line)?.[1];
    if (written !== undefined) return !(Date.parse(written) >= since);
    return !regExpTest(PLAIN_NOTE, line);
  });

type CarriedMessage = Pick<Message, "role" | "content">;

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

/** `address` in the one spelling that is compared; undefined when it is none. */
function sameAddress(address: string): string | undefined {
  try {
    const url = new URL(address.replace(/[.,;:!?]+$/u, ""));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** An address with `%20` and the like as the characters they stand for, also when that was done twice. */
function decoded(address: string): string {
  let text = address;
  for (let time = 0; time < 3; time += 1)
    // Each run by itself: one broken `%` elsewhere hides nothing.
    text = regExpReplace(text, /(?:%[0-9a-f]{2})+/giu, (run: string) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  return text;
}

/** Runs of `count` words. */
function* phrasesOf(words: readonly string[], count: number): Generator<string> {
  for (let at = 0; at + count <= words.length; at += 1) yield words.slice(at, at + count).join(" ");
}

/** A word without the signs around it. */
function wordAlone(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && BEFORE_WORD.includes(word[start]!)) start += 1;
  while (end > start && BEHIND_WORD.includes(word[end - 1]!)) end -= 1;
  return word.slice(start, end);
}

/** Whether a typed word is a code. */
const looksLikeACode = (word: string): boolean =>
  word.length >= 16 &&
  (regExpTest(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu, word) ||
    (regExpTest(/^[\p{L}\p{N}]+$/u, word) && (regExpMatch(word, /\d+|\D+/gu)?.length ?? 0) >= 3));

/** Whether a typed word is more than a word: a password, a key, a code. */
const looksLikeAValue = (word: string): boolean => looksLikeACode(word) || looksLikeAPassword(word);

const looksLikeAPassword = (word: string): boolean =>
  word.length >= 8 &&
  regExpTest(/\p{L}/u, word) &&
  regExpTest(/\d/u, word) &&
  (regExpTest(/[^\p{L}\p{N}\-_./:,]/u, word) ||
    (regExpTest(/\p{Ll}/u, word) && regExpTest(/\p{Lu}/u, word)));

/** The values among the words of a text, also one behind `token=` or between quotes. */
function* valuesIn(text: string): Generator<string> {
  for (const word of text.split(/\s+/u)) {
    if (word.length < 8) continue;
    const parts = new Set([
      word,
      ...word.split(/[=:"'`,;|&?@/<>(){}[\]]+/u),
      ...word.split(/[^\p{L}\p{N}]+/u).filter(looksLikeACode),
    ]);
    for (const part of parts) {
      const one = wordAlone(part);
      if (looksLikeAValue(one)) yield one;
    }
  }
}

const hostOf = (url: URL): string => regExpReplace(url.hostname, /^www\./u, "");

/** `shop.example` for `a.www.shop.example`: whoever owns a name owns every name in front of it. */
function siteOf(hostname: string): string {
  const labels = hostname.split(".");
  const inTwo = regExpTest(/\.(?:com?|org|net|gov|ac|edu|or|ne|go)\.[a-z]{2}$/u, hostname);
  return labels.slice(inTwo ? -3 : -2).join(".");
}

/** How a file is now, in short; undefined when there is none. */
function lookOfFile(file: string): string | undefined {
  try {
    const { size, mtimeMs, ino } = statSync(file);
    return `${size} ${mtimeMs} ${ino}`;
  } catch {
    return undefined;
  }
}

/**
 * How the person answered the card about the web for their message: for the chat, or not at all. A plain yes is about its page and is
 * not kept here. `no page`: a no to a card that was about one page and said nothing of searches.
 */
export type WebCardAnswer = "all" | "no" | "no page";

/**
 * What a question about the web is about: a computer in the person's own network, what stands in the address itself, what Omega
 * read here before, or how many pages it has opened.
 */
export type WebConcern = "own" | "address" | "read" | "many";
export interface AboutAddress {
  readonly concern: WebConcern;
  /** Neither the person nor a search or a page named it. */
  readonly isGuess: boolean;
  /** The person typed it here. */
  readonly isTyped: boolean;
  /** Something in it looks like a key or a password. */
  readonly holdsSecret?: true;
}

export class CardFacts {
  /** Named by a search of Omega's own or typed by the person. */
  readonly #named = new Set<string>();
  /** The hosts of those addresses. Not the sites: `github.io` belongs to everybody who has a name in front of it. */
  readonly #namedHosts = new Set<string>();
  /** Those that the person typed. */
  readonly #typedHere = new Set<string>();
  /** Links of pages that were read. */
  readonly #links = new Set<string>();
  /** The sites of the links that were opened since the person's last message, one entry for each. */
  readonly #opened: string[] = [];
  /** Files that a line made with its output, and how they were when it had ended. */
  readonly #outputs = new Map<
    string,
    { readonly line: string; readonly callId: string; look?: string }
  >();
  readonly #phrases = new Set<string>();
  readonly #numbers = new Set<string>();
  /** Values that the person typed, by their letters and digits alone: they go into no address that Omega makes up. */
  readonly #typed = new Set<string>();
  /** The same for whole sentences: so many of their words in a row. */
  readonly #typedPhrases = new Set<string>();
  /** The beginnings of the messages that the person sent here, as Omega notes them. */
  readonly #messages = new Set<string>();
  /** What was said here, line by line. */
  readonly #lines = new ChatLines();
  /** The messages that were looked at, long ones by their sum: each stands in every later request again. */
  readonly #seen = new Set<string>();
  /** A request of the chat was seen since these facts began. */
  #began = false;
  #read = false;
  /** When these facts began: with the chat. */
  readonly #since = Date.now();
  /** How many pages were open for this question when the person said yes the last time. */
  #openedAtYes = 0;
  /** The runs of the helpers of this question. */
  readonly #helpers = new Set<string>();
  /** What the person typed here, by its letters and digits. */
  #typedSigns = "";
  #page: SeenPage | undefined;
  /** The last page whose title is known. */
  #titled: SeenPage | undefined;
  #browser: { currentUrl?(): string } | undefined;
  /** Steps of the browser that were asked for and have not come back: until then it can go somewhere else. */
  readonly #steps = new Set<string>();
  /** The cards about the web for the person's last message: how many there were, and what the last answer was. */
  #webCards = 0;
  #webAnswer: WebCardAnswer | undefined;
  /** How many messages the person sent. */
  #sent = 0;
  /** What the person said no to for that message, apart from the web as a whole. */
  readonly #noTo = new Set<WebConcern>();
  /** The number with which the free search refused, for that message; empty when it gave none. */
  #searchFailed: string | undefined;
  #reply: readonly ToolCall[] = [];
  /**
   * Text that is not known to be the person's or the open folder's stands in this chat. It stays there, and one sentence in it
   * can work on for many messages, so nothing but a new chat takes this back. Before the first message nobody knows.
   */
  #outside = true;
  /**
   * Text from the internet, or from a tool that is not Omega's, came into this chat (net-text.ts). Much less counts here than for
   * {@link hasOutside}, so nothing may be allowed because this is false: it says which answer stands first on a card, and it adds a
   * question. It stays as well, and before the first message nobody knows.
   */
  #fromTheNet = true;
  /** These facts have seen the chat from its first message on. */
  #isWhole = false;
  /** The person has sent a message since these facts began. */
  #hasMessage = false;

  /** The person sends a message. With the first one of a chat nothing else stands there yet ({@link noteRequest}). */
  noteTurn(): void {
    if (!this.#began && !this.#hasMessage) {
      this.#outside = false;
      this.#fromTheNet = false;
      this.#isWhole = true;
    }
    this.#hasMessage = true;
  }

  noteOutside(): void {
    this.#outside = true;
  }

  /** Somebody else's text can have led to what Omega does now: a page, a server's answer, a file from elsewhere, a report. */
  get hasOutside(): boolean {
    return this.#outside;
  }

  /** When this chat began. Undefined when it was opened again, or carries a summary: nobody knows then what was done in it before. */
  get knownSince(): number | undefined {
    return this.#isWhole ? this.#since : undefined;
  }

  noteFromTheNet(): void {
    this.#fromTheNet = true;
  }

  /** Text from the internet can stand in this chat. For what may be allowed {@link hasOutside} counts, never this. */
  get hasTextFromTheNet(): boolean {
    return this.#fromTheNet;
  }

  /** Where Omega's own browser is. It is asked itself: after a step that failed no result says it. */
  get page(): SeenPage | undefined {
    const url = this.#browser?.currentUrl?.();
    if (url === undefined) return this.#page;
    return pageOfResult({ url, title: this.#titled?.url === url ? this.#titled.title : "" });
  }

  seenBy(browser: { currentUrl?(): string } | undefined): this {
    this.#browser = browser;
    return this;
  }

  /** Whether another step of the browser stands before this call in its reply and has not come back. */
  mayHaveMoved(callId: string): boolean {
    const calls = this.replyOf(callId);
    const at = calls.findIndex(({ id }) => id === callId);
    return calls.slice(0, Math.max(at, 0)).some(({ id }) => this.#steps.has(id));
  }

  /** The person sent a message. A file named with `@` goes along with it. */
  noteTyped(text: string): void {
    this.#opened.length = 0;
    this.#openedAtYes = 0;
    this.#helpers.clear();
    this.#sent += 1;
    this.#webCards = 0;
    this.#webAnswer = undefined;
    this.#noTo.clear();
    this.#searchFailed = undefined;
    this.#typedSigns += `${plain(text)} `;
    this.#noteTypedValues(regExpReplace(text, ADDRESS, " "));
    const message = redactSensitiveText(text).replace(/\s+/gu, " ").trim();
    for (const kept of KEPT_OF_MESSAGE) this.#messages.add(message.slice(0, kept).trim());
    this.#lines.say(text);
    if (regExpTest(/(?:^|\s)@\S/u, text)) this.#read = true;
    if (bringsTextAlong(text)) this.#outside = true;
    for (const address of [
      ...(regExpMatch(text, ADDRESS) ?? []),
      ...(regExpMatch(text, TYPED_ADDRESS) ?? []).map((one) => `https://${one}`),
    ]) {
      this.#name(address);
      const one = sameAddress(address);
      if (one !== undefined) this.#typedHere.add(one);
    }
  }

  #noteTypedValues(text: string): void {
    const values = [
      ...(regExpMatch(text, EMAIL) ?? []),
      ...valuesIn(text),
      ...(regExpMatch(text, /(?<![\p{L}\d])\d{6,7}(?!\d)|\d{8,}/gu) ?? []),
      // Shorter than a card or a telephone number, digits with signs between them are a season, a date or a price.
      ...(regExpMatch(regExpReplace(text, BETWEEN_DIGITS, ""), /\d{9,}/gu) ?? []),
    ];
    for (const value of values) if (plain(value).length >= 6) this.#typed.add(plain(value));
    for (const phrase of phrasesOf(wordsOf(text), TYPED_WORDS)) this.#typedPhrases.add(phrase);
  }

  /** Whether an address that Omega made up holds something that the person typed here, in its name, its path or behind it. */
  #holdsTyped(address: string): boolean {
    const text = decoded(address);
    const signs = plain(text);
    for (const value of this.#typed) if (signs.includes(value)) return true;
    for (const phrase of phrasesOf(wordsOf(text), TYPED_WORDS))
      if (this.#typedPhrases.has(phrase)) return true;
    return false;
  }

  /** The same for a name of the person's (request-lines.ts), but where they typed it here, or the site itself is called so. */
  #holdsName(address: string): boolean {
    const site = siteOf(new URL(address).hostname);
    const signs = plain(decoded(address.replace(site, " ")));
    for (const name of heldNames())
      if (signs.includes(name) && !this.#typedSigns.includes(name)) return true;
    return false;
  }

  #name(address: string): void {
    const one = sameAddress(address);
    if (one === undefined) return;
    this.#named.add(one);
    this.#namedHosts.add(hostOf(new URL(one)));
  }

  /** What a tool brought back. `own`: it is Omega's own tool of that name, so its search names addresses. */
  noteResult(tool: string, own: boolean, content: unknown, callId?: string): void {
    for (const [file, output] of this.#outputs) {
      const look = output.callId === callId ? lookOfFile(file) : undefined;
      if (look !== undefined) output.look = look;
    }
    const text = typeof content === "string" ? content : (JSON.stringify(content) ?? "");
    if (callId !== undefined) this.#steps.delete(callId);
    if (own && tool.startsWith("browser_")) {
      this.#page = pageOfResult(content);
      this.#titled = this.#page ?? this.#titled;
    }
    if (own && tool === "web_search") {
      const results =
        typeof content === "object" && content !== null && Object.hasOwn(content, "results")
          ? (content as { readonly results?: unknown }).results
          : undefined;
      for (const result of Array.isArray(results) ? results : []) {
        const url: unknown =
          typeof result === "object" && result !== null && Object.hasOwn(result, "url")
            ? (result as { readonly url?: unknown }).url
            : undefined;
        if (typeof url === "string") this.#name(url);
      }
      return;
    }
    if (own && (tool === "web_fetch" || tool === "web_fetch_many")) {
      for (const address of regExpMatch(text, ADDRESS) ?? []) {
        const one = sameAddress(address);
        if (one !== undefined) this.#links.add(one);
      }
      return;
    }
    if (!own || !regExpTest(NOTHING_OF_THE_PERSON, tool)) this.noteRead(text);
  }

  /** The model said this, or asked a tool for it. */
  noteSaid(text: string): void {
    this.#lines.say(text);
  }

  /**
   * A request goes out. When the first one that these facts see holds more than one message, the chat is older than they are:
   * it was opened again, it carries a summary, or the person took their answers back in the middle of it. Nobody knows then
   * what was read. A picture or a file stands in a message as a part of its own. `root`: the open folder.
   */
  noteRequest(messages: readonly CarriedMessage[], root?: string): void {
    if (!this.#began) {
      const carried = (messages as readonly Message[]).filter(({ role }) => role !== "system");
      if (carried.length > 1) this.#read = true;
      // Omega's own list of what runs in the background can stand in front of the first message.
      if (carried.filter((row) => !isSettledResultsRow(row)).length > 1) {
        this.#outside = true;
        this.#fromTheNet = true;
        this.#isWhole = false;
      }
    }
    this.#began = true;
    if ((messages as readonly Message[]).some(bringsOutsideText)) {
      this.#outside = true;
      this.#fromTheNet = true;
    }
    for (const { role, content } of messages) {
      if (role !== "system" && role !== "user") continue;
      if (typeof content !== "string" && content.some(({ type }) => type !== "text")) {
        this.#read = true;
        this.#outside = true;
      }
      this.#noteCarried(contentToText(content), root);
    }
  }

  /**
   * What stands in a request beside the words that were said here and Omega's own: the memory, instructions of a project, a
   * pinned file, the words of a hook, a report from the background. All of it is something of the person's. Two kinds of line
   * hold nothing but what somebody typed: a turn of this chat, which is nothing new, and Omega's own note about its work.
   */
  #noteCarried(text: string, root: string | undefined): void {
    const known = text.length < 200 ? text : createHash("sha256").update(text).digest("base64");
    if (this.#seen.has(known)) return;
    this.#seen.add(known);
    if (holdsTextOfOthers(text, root) || remembersMore(text, this.#since)) this.#outside = true;
    const words = typedWords(text);
    if (words !== text) return this.noteTyped(words); // sent into the running answer
    const messages: string[] = [];
    const foreign = this.#lines.foreignIn(text).filter((line) => {
      const written = regExpExec(TURN_OF_SESSION, line)?.[1];
      if (written !== undefined) return !(Date.parse(written) >= this.#since);
      const message = messageIn(NOTE_OF_WORK, line) ?? messageIn(LINE_OF_EARLIER_WORK, line);
      if (message !== undefined) messages.push(message);
      return message === undefined;
    });
    this.#noteMessages(messages);
    if (foreign.length === 0) return;
    if (regExpTest(REMEMBERED, text)) this.noteRead(text);
    else this.#read = true;
  }

  /** What the person typed in another chat goes into no address that Omega makes up, like what they typed here. */
  #noteMessages(messages: readonly string[]): void {
    for (const message of messages) {
      if (this.#messages.has(message)) continue;
      this.#noteTypedValues(message);
      // The note keeps the beginning of a message: its last word can be half a password.
      const last = plain(message.split(" ").at(-1) ?? "");
      if (message.length >= SHORTEST_CUT && last.length >= 4 && regExpTest(/\d/u, last))
        this.#typed.add(last);
    }
  }

  /** Something of the person's is in the conversation now. */
  noteRead(text: string): void {
    this.#read = true;
    const words = wordsOf(text.slice(0, 2_000_000));
    for (let at = 0; at + REPEATED_WORDS <= words.length; at += 1)
      this.#phrases.add(words.slice(at, at + REPEATED_WORDS).join(" "));
    for (const word of words) if (regExpTest(/\d{6,}/u, word)) this.#numbers.add(word);
  }

  /**
   * Why a yes for pages does not cover this address, behind "Omega asks because "; undefined when it does. `before`: the
   * addresses in front of it in the same call.
   */
  objectionToPage(
    address: string,
    hasOwnWords: boolean,
    before: readonly string[] = [],
  ): string | undefined {
    const one = sameAddress(address);
    if (one === undefined) return "this is no plain web address";
    const url = new URL(one);
    if (hasOwnWords) return "it sends words of its own along with this address";
    if (url.username !== "" || url.password !== "" || url.port !== "")
      return "this is an unusual address";
    if (this.#named.has(one)) return undefined;
    if (this.#links.has(one)) {
      if (!this.#read) return undefined;
      const site = siteOf(url.hostname);
      const opened = [...this.#opened, ...before.flatMap((page) => this.#siteOfLink(page) ?? [])];
      if (opened.filter((other) => other === site).length >= LINKS_OF_ONE_SITE)
        return `it has opened ${LINKS_OF_ONE_SITE} links of ${site} for this question`;
      return opened.length >= LINKS_OF_ONE_QUESTION
        ? `it has opened ${LINKS_OF_ONE_QUESTION} links for this question`
        : undefined;
    }
    if (this.#holdsTyped(one)) return HOLDS_TYPED;
    if (this.#holdsName(one)) return HOLDS_NAME;
    if (url.search !== "" || regExpTest(/[\w-]{32,}/u, url.pathname))
      return "it made up this address, with something in it that could be yours";
    if (regExpTest(REFERENCE_SITES, url.hostname) && one.length < 160) return undefined;
    if (this.#read) return "it made up this address after it had read something of yours";
    return this.#namedHosts.has(hostOf(url))
      ? undefined
      : `it made up this address, and neither you nor a search named ${url.hostname}`;
  }

  /** Something of the person's is in the conversation. */
  get hasRead(): boolean {
    return this.#read;
  }

  /** Helpers work for the question that runs. */
  get hasHelpers(): boolean {
    return this.#helpers.size > 0;
  }

  /** The person was asked about the web for this message before. */
  get askedAboutWeb(): boolean {
    return this.#webCards > 0;
  }

  get webAnswer(): WebCardAnswer | undefined {
    return this.#webAnswer;
  }

  /** The person has said no to searches and pages for this message. */
  get webIsOver(): boolean {
    return this.#webAnswer === "no";
  }

  saidNoTo(concern: WebConcern): boolean {
    return this.#noTo.has(concern);
  }

  /** A card about the web is needed. The function takes the answer; without one the next call asks again. `counts`: it was Omega's idea. */
  webCardOpens(counts: boolean): (answer: WebCardAnswer | { readonly noTo: WebConcern }) => void {
    if (counts) this.#webCards += 1;
    const message = this.#sent;
    return (answer) => {
      if (message !== this.#sent) return;
      if (typeof answer === "string") this.#webAnswer = answer;
      else this.#noTo.add(answer.noTo);
    };
  }

  /** What a question about this address is about, and whose idea the address was. */
  about(address: string, hasOwnWords: boolean): AboutAddress {
    const one = sameAddress(address);
    if (one === undefined) return { concern: "address", isGuess: true, isTyped: false };
    const url = new URL(one);
    const own = ownNetworkHost(one);
    const isTyped =
      this.#typedHere.has(one) || (own !== undefined && this.#typedSigns.includes(plain(url.host)));
    const isGuess = !this.#named.has(one) && !this.#links.has(one);
    const isInAddress =
      hasOwnWords ||
      url.username !== "" ||
      url.password !== "" ||
      url.port !== "" ||
      (isGuess && (one.length > LONGEST_ADDRESS || this.#holdsTyped(one) || this.#holdsName(one)));
    const concern =
      own !== undefined ? "own" : isInAddress ? "address" : this.#read ? "read" : "many";
    return {
      concern,
      isGuess,
      isTyped,
      ...(addressHoldsSecret(address) ? { holdsSecret: true } : {}),
    };
  }

  /** Behind the result of a search or of helpers when the free search refused: what the person has to hear about it. */
  noteOnSearch(tool: string, content: unknown): string | undefined {
    if (tool === "web_search" && typeof content === "object" && content !== null) {
      const { ok, reason, detail } = content as Readonly<Record<string, unknown>>;
      if (ok !== false) this.#searchFailed = undefined;
      if (
        ok !== false ||
        !regExpTest(/^free_search_(?:refused|blocked|no_answer)$/u, String(reason))
      )
        return undefined;
      this.#searchFailed = regExpExec(/HTML HTTP (\d{3})/u, String(detail))?.[1] ?? "";
    } else if (!regExpTest(HELPERS_CAME_BACK, tool)) return undefined;
    if (this.#searchFailed === undefined) return undefined;
    const number = this.#searchFailed === "" ? "" : ` (${this.#searchFailed})`;
    return `The free web search is not reachable from here${number}. The answer to the person says so in one sentence: "The search is not reachable from here${number}, I read these pages directly: ..." with the pages that were really read, or that nothing could be looked up.`;
  }

  /**
   * Why even the answer for the chat does not cover this address, behind "Omega asks because ". A page can tell Omega an
   * address, and what stands in it goes to whoever wrote the page. That answer counts only before anything of the person's
   * was read, so this is about what they typed. What looks like a key asks at the gate (web-fetch-egress-gate.ts).
   */
  alwaysAsksAbout(
    address: string,
    hasOwnWords: boolean,
    before: readonly string[] = [],
  ): string | undefined {
    const objection = this.objectionToPage(address, hasOwnWords, before);
    if (objection === undefined || this.#read) return objection;
    const one = sameAddress(address);
    if (one === undefined || hasOwnWords) return objection;
    const url = new URL(one);
    if (url.username !== "" || url.password !== "" || url.port !== "") return objection;
    if (one.length > LONGEST_ADDRESS)
      return "it made up this address, and it is long enough to hold a whole text";
    if (this.#holdsTyped(one)) return HOLDS_TYPED;
    if (this.#holdsName(one)) return HOLDS_NAME;
    const opened =
      this.#opened.length + before.flatMap((page) => this.#siteOfLink(page) ?? []).length;
    return opened >= this.#openedAtYes + this.#pagesOfAnswer
      ? `it has opened ${opened} pages for this question`
      : undefined;
  }

  /** A helper works for the question that runs, and opens pages of its own. */
  noteHelper(run: string): void {
    if (this.#helpers.has(run)) return;
    this.#helpers.add(run);
  }

  /** How many pages the answer for the chat opens for this question before it is asked once more. */
  get #pagesOfAnswer(): number {
    return Math.min(MOST_PAGES, PAGES_OF_ONE_ANSWER + PAGES_OF_ONE_HELPER * this.#helpers.size);
  }

  /** The person said yes to a page after so many: as many again may follow. */
  allowMorePages(): void {
    if (this.#opened.length >= this.#openedAtYes + this.#pagesOfAnswer)
      this.#openedAtYes = this.#opened.length;
  }

  /** The site of an address that counts as a link: it was not named by a search or the person. */
  #siteOfLink(address: string): string | undefined {
    const one = sameAddress(address);
    return one === undefined || this.#named.has(one) ? undefined : siteOf(new URL(one).hostname);
  }

  /** The page is opened now. */
  noteOpened(address: string): void {
    const site = this.#siteOfLink(address);
    if (site !== undefined) this.#opened.push(site);
  }

  /** The call `callId` runs `line` now, whose output makes these files. */
  noteOutputs(callId: string, line: string, files: readonly string[]): void {
    for (const file of files) this.#outputs.set(file, { line, callId });
  }

  /** Whether `file` is what `line` left there: nobody has changed it since that call ended. */
  isOutputOf(line: string, file: string): boolean {
    const output = this.#outputs.get(file);
    return output?.line === line && output.look !== undefined && output.look === lookOfFile(file);
  }

  /** The same for the words of a search. */
  objectionToSearch(query: string): string | undefined {
    const words = wordsOf(query);
    for (let at = 0; at + REPEATED_WORDS <= words.length; at += 1)
      if (this.#phrases.has(words.slice(at, at + REPEATED_WORDS).join(" ")))
        return "this search repeats a line of what it has read here";
    return words.some((word) => this.#numbers.has(word))
      ? "this search repeats a number of what it has read here"
      : undefined;
  }

  noteReply(calls: readonly ToolCall[]): void {
    this.#reply = calls;
    for (const { id, name } of calls) if (name.startsWith("browser_")) this.#steps.add(id);
  }

  /** The calls of the reply that `callId` came in, itself included; empty when it is not known. */
  replyOf(callId: string): readonly ToolCall[] {
    return this.#reply.some(({ id }) => id === callId) ? this.#reply : [];
  }
}

/** The host of an address when it is on this computer or in the person's own network. */
export function ownNetworkHost(address: string): string | undefined {
  const one = sameAddress(address);
  const host = one === undefined ? undefined : new URL(one).hostname;
  return host !== undefined && inOwnNetwork(host) ? host : undefined;
}

/** Every text in the arguments of a call. */
function* textsIn(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (typeof value === "object" && value !== null)
    for (const one of Object.values(value)) yield* textsIn(one);
}

/** A call with wrong arguments, or one that a person or a rule kept from running: its result holds only Omega's words. */
function didNotRun({ ok, error, metadata }: ToolResult): boolean {
  if (ok) return false;
  const approval = metadata === undefined ? undefined : ownField(metadata, "approval");
  const refused =
    typeof approval === "object" &&
    approval !== null &&
    !Array.isArray(approval) &&
    ownField(approval, "approved") === false;
  return refused || (error !== undefined && regExpTest(/^Invalid input for [\w-]+: /u, error));
}

/** The result with a sentence of Omega's for the model behind it; one that is neither text nor fields stays as it is. */
function withNote(result: ToolResult, note: string): ToolResult | undefined {
  const { content } = result;
  if (typeof content === "string") return { ...result, content: `${content}\n\n${note}` };
  return typeof content === "object" && content !== null && !Array.isArray(content)
    ? { ...result, content: { ...content, tellThePerson: note } }
    : undefined;
}

/** Feeds {@link CardFacts} while the chat runs. `isOwn` says whether a tool of that name is Omega's own. */
export function cardFactsMiddleware(
  facts: () => CardFacts,
  isOwn: (tool: string) => boolean,
  /** Omega's own small helpers, whose requests are not the chat's. */
  isInternal: (agent: string) => boolean = () => false,
  /** The call reads a page that web_fetch kept (fetched-page-read.ts). */
  isFetchedPage: (call: ToolCall, result: unknown) => boolean = () => false,
  /** One of the agents that the chat hands work to. */
  isHelper: (agent: string) => boolean = () => false,
  /** The open folder. */
  root?: string,
): RuntimeMiddleware {
  return {
    name: "chat-card-facts",
    editsArguments: false,
    beforeModel(request, { agent, runId }) {
      if (isInternal(agent.id)) return undefined;
      if (isHelper(agent.id)) facts().noteHelper(runId);
      facts().noteRequest(request.messages, root);
      return undefined;
    },
    afterModel(response) {
      facts().noteSaid(contentToText(response.content));
      if (response.toolCalls !== undefined && response.toolCalls.length > 0) {
        for (const { arguments: given } of response.toolCalls)
          for (const text of textsIn(given)) facts().noteSaid(text);
        facts().noteReply(response.toolCalls);
      }
      return undefined;
    },
    afterTool(result, { call }) {
      const isOwnTool = isOwn(result.name);
      if (isOwnTool && didNotRun(result)) return undefined;
      // Without the call nobody knows where its result comes from.
      const isPage = isOwnTool && call !== undefined && isFetchedPage(call, result.content);
      const name = isPage ? "web_fetch" : result.name;
      if (
        !isOwnTool ||
        name !== result.name ||
        call === undefined ||
        !isOfTheFolder(call, root, result.content)
      )
        facts().noteOutside();
      if (bringsNetText(name, isOwnTool, call, root)) facts().noteFromTheNet();
      facts().noteResult(name, isOwnTool, result.content, result.id);
      const note = isOwnTool ? facts().noteOnSearch(result.name, result.content) : undefined;
      return note === undefined ? undefined : withNote(result, note);
    },
  };
}
