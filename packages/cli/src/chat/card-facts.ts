/**
 * What an approval card has to know about the chat so far: which web addresses a search, the person or a page named,
 * whether something of the person's was read, and which calls came in the same reply. Kept in memory only.
 */
import { statSync } from "node:fs";
import type { RuntimeMiddleware, ToolCall } from "@omega/core";
import { regExpMatch, regExpReplace, regExpTest } from "../own-fields.js";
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
/** Words in a row that show that a search repeats what was read. */
const REPEATED_WORDS = 5;
/** Results that hold nothing of the person's: the web, Omega's own lists, and receipts of changes. */
const NOTHING_OF_THE_PERSON =
  /^(?:web_search|web_fetch|web_fetch_many|video_transcript|tool_search|file_write|edit_file|file_move|file_delete|.*_status|plan_task_tree|remember|load_skill)$/u;
/** The headings under which Omega puts what it remembers about the person into a request. */
const REMEMBERED = /Memory context[ :(]|Known facts about the user/u;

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

export class CardFacts {
  /** Named by a search of Omega's own or typed by the person. */
  readonly #named = new Set<string>();
  /** The hosts of those addresses. Not the sites: `github.io` belongs to everybody who has a name in front of it. */
  readonly #namedHosts = new Set<string>();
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
  #read = false;
  #reply: readonly ToolCall[] = [];

  /** The person sent a message. A file named with `@` goes along with it. */
  noteTyped(text: string): void {
    this.#opened.length = 0;
    if (regExpTest(/(?:^|\s)@\S/u, text)) this.#read = true;
    for (const address of regExpMatch(text, ADDRESS) ?? []) this.#name(address);
    for (const address of regExpMatch(text, TYPED_ADDRESS) ?? []) this.#name(`https://${address}`);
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
    if (url.search !== "" || regExpTest(/[\w-]{32,}/u, url.pathname))
      return "it made up this address, with something in it that could be yours";
    if (regExpTest(REFERENCE_SITES, url.hostname) && one.length < 160) return undefined;
    if (this.#read) return "it made up this address after it had read something of yours";
    return this.#namedHosts.has(hostOf(url))
      ? undefined
      : `it made up this address, and neither you nor a search named ${url.hostname}`;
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

/** Feeds {@link CardFacts} while the chat runs. `isOwn` says whether a tool of that name is Omega's own. */
export function cardFactsMiddleware(
  facts: () => CardFacts,
  isOwn: (tool: string) => boolean,
): RuntimeMiddleware {
  return {
    name: "chat-card-facts",
    editsArguments: false,
    beforeModel(request) {
      for (const { content } of request.messages)
        if (typeof content === "string" && regExpTest(REMEMBERED, content))
          facts().noteRead(content);
      return undefined;
    },
    afterModel(response) {
      if (response.toolCalls !== undefined && response.toolCalls.length > 0)
        facts().noteReply(response.toolCalls);
      return undefined;
    },
    afterTool(result) {
      facts().noteResult(result.name, isOwn(result.name), result.content, result.id);
      return undefined;
    },
  };
}
