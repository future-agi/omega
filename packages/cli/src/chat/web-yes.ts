/**
 * Searches and public pages at the approval gate are one kind. A plain yes holds for the question that runs, the answer
 * for the chat until it ends. The answer for the chat also covers an address that Omega made up, as long as nothing of the
 * person's was read; a plain yes to such an address is for that page. Neither covers an address in the person's own network,
 * or one that could carry something of theirs away (card-facts.ts).
 */
import { webFetchRequestUrl, type JsonObject } from "@omega/core";
import { ownField } from "../own-fields.js";
import { ownNetworkHost } from "./card-facts.js";
import { redactApprovalVisibleText } from "./sensitive-text-redaction.js";
import type { SessionToolApprovals, Standing } from "./session-tool-approvals.js";
import type { CardYes } from "./types.js";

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
}

/** Undefined for every other tool, and for arguments that name no address or search. */
export function answerToWeb(
  tool: string,
  args: JsonObject,
  answers: SessionToolApprovals,
  standing: Standing,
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
    return { covered: false, shows, card: { title, about, always }, opens: () => undefined };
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
  );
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
): WebAnswer {
  if (objection !== undefined)
    return { covered: false, shows, card: { ...card, because: objection }, opens };
  if (madeUp === undefined ? answers.allowsPages(standing) : answers.allowsMadeUpPages(standing))
    return { covered: true, shows, card, opens };
  return {
    covered: false,
    shows,
    card: {
      ...card,
      // Words that look like a key or a password go out with the call: that is more than reading.
      ...(madeUp === undefined
        ? { once: "yes, for this question", ...(redactApprovalVisibleText(shows) === shows ? { onlyReads: true as const } : {}) }
        : { because: madeUp }),
      again: `don't ask again for searches and public pages ${UNTIL_CLOSED}`,
      brief: "searches and public pages",
      note: answers.facts.hasRead
        ? "Omega then opens the pages that you, a search or another page named. It has read something of yours, so it still asks before it opens an address it made up."
        : "Omega then opens any public page by itself. It still asks when an address looks like it holds a key, and after it has read something of yours before it opens an address it made up.",
    },
    keep: answers.pagesOnCard(standing, true),
    ...(madeUp === undefined ? { keepForQuestion: answers.pagesOnCard(standing, false) } : {}),
    opens,
  };
}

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
