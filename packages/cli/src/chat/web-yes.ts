/**
 * Searches and public pages at the approval gate are one kind. A plain yes holds for the question that runs, the answer
 * for the chat until it ends. The answer for the chat also covers an address that Omega made up, as long as nothing of the
 * person's was read; a plain yes to such an address is for that page. Neither covers an address in the person's own network,
 * or one that could carry something of theirs away (card-facts.ts).
 * As soon as helpers work, or a second page is asked for, the card can speak for the whole message: after a no nothing else is
 * opened for it, and nobody is asked again. After a plain yes the next page asks again.
 */
import { webFetchRequestUrl, type JsonObject, type ToolCall } from "@omega/core";
import { ownField } from "../own-fields.js";
import {
  ownNetworkHost,
  type AboutAddress,
  type CardFacts,
  type WebConcern,
} from "./card-facts.js";
import { redactApprovalVisibleText } from "./sensitive-text-redaction.js";
import type { SessionToolApprovals, Standing } from "./session-tool-approvals.js";
import type { CardYes } from "./types.js";

/** The tools whose calls the answer about the web covers. */
export const WEB_CALLS: ReadonlySet<string> = new Set([
  "web_search",
  "web_fetch",
  "web_fetch_many",
  "video_transcript",
]);

export interface WebAnswer {
  /** An earlier answer covers the call. */
  readonly covered: boolean;
  /** The lines of the card in place of the tool's arguments. */
  readonly shows: string;
  readonly card: CardYes;
  /** Keeps the answer for the chat; undefined when the card does not offer it. */
  readonly keep?: () => void;
  /** Keeps a plain yes for the question that runs. */
  readonly keepForQuestion?: () => void;
  /** The call goes ahead: its pages count as opened. */
  readonly opens: () => void;
  /** The answer for the whole message leaves the call out. It comes before all that would let it run without a question. */
  readonly ended: () => Unasked | undefined;
  /** Why the call is refused in place of one more card; undefined where a card may come. `found`: what the gate itself found. */
  readonly unasked: (found?: WebConcern) => Unasked | undefined;
  /** The card is needed. The function takes how it ended: `kept` the answer for the chat, `once` a plain yes, or `no`; without one nobody answered. */
  readonly asks: (found?: WebConcern) => (end?: "kept" | "once" | "no") => void;
}

/** Why nobody is asked: for the person, and for the model. */
export interface Unasked {
  readonly person: string;
  readonly model: string;
}

/** The call as the rule for one message sees it. */
interface Asked {
  readonly shows: string;
  /** Why the answer for the chat does not cover it, and what that is about. */
  readonly objection?: string | undefined;
  readonly about?: AboutAddress | undefined;
  readonly isSearch?: boolean;
}

/** Undefined for every other tool, and for arguments that name no address or search. */
export function answerToWeb(
  tool: string,
  args: JsonObject,
  answers: SessionToolApprovals,
  standing: Standing,
  callId?: string,
): WebAnswer | undefined {
  const { facts } = answers;
  if (tool === "web_search") {
    const query = ownField(args, "query");
    if (typeof query !== "string" || query.trim() === "") return undefined;
    return answer(
      answers,
      standing,
      query,
      { title: "search the web", about: "search" },
      facts.objectionToSearch(query),
      () => undefined,
      undefined,
      { concern: "read", isGuess: true, isTyped: false },
    );
  }
  const pages = pagesOf(tool, args);
  if (pages === undefined) return undefined;
  const shows = pages
    .map(({ url, words }) => (words === undefined ? url : `${url}   with ${words}`))
    .join("\n");
  const title = pages.length === 1 ? "read a web page" : `read ${pages.length} web pages`;
  const about = pages.length === 1 ? "address" : "addresses";
  const own = pages
    .map(({ address }) => ownNetworkHost(address))
    .find((host) => host !== undefined);
  if (own !== undefined) {
    const here = /^(?:localhost|127\.|\[?::1|0\.)/u.test(own);
    const always = `this address is ${here ? `on this computer (${own})` : "inside your own network"}`;
    const asked = { shows, objection: always, about: aboutAll(facts, pages) };
    return {
      covered: false,
      shows,
      card: { title, about, always, ...noToAllLikeIt(facts) },
      opens: () => undefined,
      ended: () => endedFor(facts, asked),
      unasked: (found) => unaskedFor(facts, asked, found),
      asks: () => asksFor(facts, asked, false),
    };
  }
  const addresses = pages.map(({ address }) => address);
  const first = (why: "objectionToPage" | "alwaysAsksAbout"): string | undefined =>
    pages
      .map(({ address, apart }, at) => facts[why](address, apart === true, addresses.slice(0, at)))
      .find((one) => one !== undefined);
  const opens = (): void => {
    facts.allowMorePages();
    for (const address of addresses) facts.noteOpened(address);
  };
  return answer(
    answers,
    standing,
    shows,
    { title, about },
    first("alwaysAsksAbout"),
    opens,
    first("objectionToPage"),
    aboutAll(facts, pages),
    callId !== undefined && facts.replyOf(callId).filter(({ name }) => name === tool).length > 1,
  );
}

/** One call for many pages is about what weighs most; it counts as typed when each of them was. */
function aboutAll(facts: CardFacts, pages: readonly Page[]): AboutAddress {
  const all = pages.map(({ address, apart }) => facts.about(address, apart === true));
  const order: readonly WebConcern[] = ["address", "own", "read", "many"];
  return {
    concern: order.find((one) => all.some(({ concern }) => concern === one)) ?? "many",
    isGuess: all.some(({ isGuess }) => isGuess),
    isTyped: all.every(({ isTyped }) => isTyped),
    ...(all.some(({ holdsSecret }) => holdsSecret === true) ? { holdsSecret: true } : {}),
  };
}

function answer(
  answers: SessionToolApprovals,
  standing: Standing,
  shows: string,
  card: CardYes,
  objection: string | undefined,
  opens: () => void,
  /** Omega made the address up: why a plain yes for the question does not cover it. */
  madeUp?: string | undefined,
  about?: AboutAddress | undefined,
  /** The same reply asks for more pages. */
  isOneOfMany = false,
): WebAnswer {
  const { facts } = answers;
  const isNamed = madeUp === undefined && objection === undefined;
  const asked = { shows, objection, about, isSearch: card.about === "search" };
  const isForAll = facts.hasHelpers || facts.askedAboutWeb || (madeUp !== undefined && isOneOfMany);
  // The answer for the chat does not cover it, but one card for a team can still speak for the pages behind it. Given once, it is not offered again.
  const isFirstOfTeam =
    objection !== undefined &&
    facts.hasHelpers &&
    about?.concern === "read" &&
    !about.isTyped &&
    facts.webAnswer !== "all";
  const rest = {
    opens,
    ended: () => endedFor(facts, asked),
    unasked: (found?: WebConcern) => unaskedFor(facts, asked, found),
    asks: (found?: WebConcern) =>
      asksFor(
        facts,
        asked,
        found === undefined && (objection === undefined || isFirstOfTeam),
        isForAll,
        found,
      ),
  };
  if (objection !== undefined && !isFirstOfTeam)
    return {
      covered: false,
      shows,
      card: { ...card, because: objection, ...noToAllLikeIt(facts) },
      ...rest,
    };
  if (
    objection === undefined &&
    !isLeftOut(facts.webAnswer, asked) &&
    (madeUp === undefined ? answers.allowsPages(standing) : answers.allowsMadeUpPages(standing))
  )
    return { covered: true, shows, card, ...rest };
  return {
    covered: false,
    shows,
    card: {
      ...card,
      // Words that look like a key or a password go out with the call: that is more than reading.
      ...(isNamed
        ? {
            once: "yes, for this question",
            ...(redactApprovalVisibleText(shows) === shows ? { onlyReads: true as const } : {}),
          }
        : { because: (objection ?? madeUp)! }),
      again: `don't ask again for searches and public pages ${UNTIL_CLOSED}`,
      brief: "searches and public pages",
      ...(isForAll ? forAll(facts, card, isNamed) : {}),
      note: facts.hasRead
        ? "Omega then opens the pages that you, a search or another page named. It has read something of yours, so it still asks before it opens an address it made up."
        : "Omega then opens any public page by itself. It still asks when an address looks like it holds a key, and after it has read something of yours before it opens an address it made up.",
    },
    keep: answers.pagesOnCard(standing, true),
    ...(isNamed ? { keepForQuestion: answers.pagesOnCard(standing, false) } : {}),
    ...rest,
  };
}

/** While helpers work, a no to such an address holds for all like it in this message, and its line says so. */
const noToAllLikeIt = (facts: CardFacts): Pick<CardYes, "no"> =>
  facts.hasHelpers ? { no: "no, no address like this for this message" } : {};

/** The person has said no for this message: that counts more than an earlier yes. */
const isLeftOut = (last: CardFacts["webAnswer"], { isSearch }: Asked): boolean =>
  last === "no" || (last === "no page" && isSearch !== true);

/** The card for the whole message. The plain yes is for this page alone, as on every other card; the no speaks for the message, and says so. */
function forAll(facts: CardFacts, { about }: CardYes, isNamed: boolean): Partial<CardYes> {
  return {
    title: "search and read public pages for this",
    ...(facts.hasHelpers ? { who: "Omega and its helpers" } : {}),
    brief: facts.hasRead ? "searches and the pages they find" : "every public page",
    ...(isNamed ? {} : { once: about === "addresses" ? "yes, these pages" : "yes, this page" }),
    no: "no, nothing else for this message",
  };
}

/** `offersAll`: the answer for the chat stands on the card. */
function asksFor(
  facts: CardFacts,
  { about, isSearch }: Asked,
  offersAll: boolean,
  isForAll = false,
  found?: WebConcern,
): ReturnType<WebAnswer["asks"]> {
  const concern = found ?? about?.concern;
  const isLimit = !offersAll && concern === "many";
  const answered = facts.webCardOpens(offersAll || !(isLimit || about?.isTyped === true));
  const isLastWord: Readonly<
    Record<"kept" | "no", Parameters<ReturnType<CardFacts["webCardOpens"]>>[0] | undefined>
  > = {
    kept: "all",
    // A no to an address that is asked about for itself is about such addresses; Omega alone may ask about the next one.
    no:
      offersAll || isLimit
        ? isForAll || isSearch === true
          ? "no"
          : "no page"
        : facts.hasHelpers && concern !== undefined
          ? { noTo: concern }
          : undefined,
  };
  return (end) => {
    // A plain yes is about its page: the next one asks again.
    const answer = end === undefined || end === "once" ? undefined : isLastWord[end];
    if (answer !== undefined) answered(answer);
  };
}

/**
 * Each address that the answer for the chat leaves out asks. Only one that a helper made up with a key or a password in it is refused
 * at once.
 */
function unaskedFor(facts: CardFacts, asked: Asked, found?: WebConcern): Unasked | undefined {
  const { shows, objection, about, isSearch } = asked;
  const { webAnswer } = facts;
  const refused = (person: string, model: string, end = ""): Unasked => ({
    person: `Omega did not run it: ${person}.`,
    model: `Not opened: ${redactApprovalVisibleText(shows).replaceAll("\n", ", ").slice(0, 1_000)}. ${model}. Nobody was asked again. Do not try other addresses in its place${end}. Go on with what is there, and say in one sentence of your answer what could not be read.`,
  });
  if (webAnswer === "no")
    return refused(
      "you said no to the web for this message",
      "The person said no to the web for this message",
    );
  if (webAnswer === "no page" && isSearch !== true)
    return refused(
      "you said no to a page for this message",
      "The person said no to opening a page for this message",
    );
  const concern = found ?? (objection === undefined ? undefined : about?.concern);
  if (facts.hasHelpers && concern !== undefined && facts.saidNoTo(concern))
    return refused(
      "you said no to an address like this for this message",
      "The person said no to an address like this for this message",
      "; a public page that the person, a search or another page named can be opened",
    );
  // What they answered about the pages that Omega wanted is no answer about one that they typed themselves.
  if (about?.isTyped === true) return undefined;
  // Nobody needs such a page, and a tired yes would give the key away.
  if (
    facts.hasHelpers &&
    about?.isGuess === true &&
    (about.holdsSecret === true || found === "address")
  )
    return refused(
      "a helper made up this address, and it holds something that looks like a key or a password",
      "Nobody named this address, and it holds something that looks like a key or a password",
      "; a page that the person, a search or another page named can be opened",
    );
  return undefined;
}

const endedFor = (facts: CardFacts, asked: Asked): Unasked | undefined =>
  facts.webIsOver ? unaskedFor(facts, asked) : undefined;

/**
 * Omega's own browser goes to the web too. Whether it asks is decided elsewhere (browser-approval-posture.ts); here only the answer of
 * the person is kept: after a no it opens nothing else of the web for the message. A file, a page in their own network and what
 * they typed themselves open as before.
 */
export function browserLeftOut(tool: string, args: unknown, facts: CardFacts): Unasked | undefined {
  const last = facts.webAnswer;
  if (tool !== "browser_open" || (last !== "no" && last !== "no page")) return undefined;
  const url = ownField((args ?? {}) as JsonObject, "url");
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const { protocol, href } = new URL(url);
  if (protocol === "file:" || protocol === "about:" || ownNetworkHost(href) !== undefined)
    return undefined;
  const about = facts.about(href, false);
  return about.isTyped ? undefined : unaskedFor(facts, { shows: href, about });
}

/** Sends the calls that the answer for the message can leave out to the gate: a search in a trusted folder does not go there by itself. */
export const webIsOverRequirement =
  (facts: () => CardFacts) =>
  (
    _tool: unknown,
    { name, arguments: args }: Pick<ToolCall, "name" | "arguments">,
  ): string | undefined =>
    (WEB_CALLS.has(name) && facts().webIsOver) || browserLeftOut(name, args, facts()) !== undefined
      ? "the person has answered the question about the web for this message"
      : undefined;

interface Page {
  readonly url: string;
  /** Words that go along with the address. */
  readonly words?: string;
  /** The whole address that is opened, with those words behind it. */
  readonly address: string;
  /** The words cannot be put behind the address. */
  readonly apart?: true;
}

function pagesOf(tool: string, args: JsonObject): readonly Page[] | undefined {
  if (tool === "web_fetch" || tool === "video_transcript") {
    const page = pageOf(args);
    return page === undefined ? undefined : [page];
  }
  if (tool !== "web_fetch_many") return undefined;
  const requests = ownField(args, "requests");
  if (!Array.isArray(requests) || requests.length === 0) return undefined;
  const pages = requests.map((one) =>
    typeof one === "object" && one !== null && !Array.isArray(one)
      ? pageOf(one as JsonObject)
      : undefined,
  );
  return pages.every((page): page is Page => page !== undefined) ? pages : undefined;
}

function pageOf(args: JsonObject): Page | undefined {
  const url = ownField(args, "url");
  if (typeof url !== "string" || url.trim() === "") return undefined;
  const query = ownField(args, "query");
  const empty =
    query === undefined ||
    query === null ||
    (typeof query === "object" && Object.keys(query).length === 0);
  if (empty) return { url: url.trim(), address: url.trim() };
  try {
    return {
      url: url.trim(),
      words: JSON.stringify(query),
      address: webFetchRequestUrl(url.trim(), query),
    };
  } catch {
    return { url: url.trim(), words: JSON.stringify(query), address: url.trim(), apart: true };
  }
}
import { UNTIL_CLOSED } from "./kept-families.js";
