/**
 * Searches and public pages at the approval gate are one kind. A plain yes holds for the question that runs, the answer
 * for the chat until it ends. Neither covers an address in the person's own network, or one that Omega made up: on a site
 * nobody named, or after it had read something of the person's (card-facts.ts).
 */
import type { JsonObject } from "@omega/core";
import { ownField } from "../own-fields.js";
import { ownNetworkHost } from "./card-facts.js";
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
  const own = pages.map(({ url }) => ownNetworkHost(url)).find((host) => host !== undefined);
  if (own !== undefined) {
    const here = /^(?:localhost|127\.|\[?::1|0\.)/u.test(own);
    const always = `this address is ${here ? `on this computer (${own})` : "inside your own network"}`;
    return { covered: false, shows, card: { title, about, always }, opens: () => undefined };
  }
  const urls = pages.map(({ url }) => url);
  const objection = pages
    .map(({ url, words }, at) => facts.objectionToPage(url, words !== undefined, urls.slice(0, at)))
    .find((one) => one !== undefined);
  return answer(answers, standing, shows, { title, about }, objection, () => {
    for (const url of urls) facts.noteOpened(url);
  });
}

function answer(
  answers: SessionToolApprovals,
  standing: Standing,
  shows: string,
  card: CardYes,
  objection: string | undefined,
  opens: () => void,
): WebAnswer {
  if (objection !== undefined)
    return { covered: false, shows, card: { ...card, because: objection }, opens };
  if (answers.allowsPages(standing)) return { covered: true, shows, card, opens };
  return {
    covered: false,
    shows,
    card: {
      ...card,
      once: "yes, for this question",
      again: "don't ask again for searches and public pages in this chat",
      brief: "searches and public pages",
      note: "Omega still asks before it opens an address it made up on a site that neither you nor a search named, and after it has read your files before it opens any address it made up.",
    },
    keep: answers.pagesOnCard(standing, true),
    keepForQuestion: answers.pagesOnCard(standing, false),
    opens,
  };
}

interface Page {
  readonly url: string;
  /** Words that go along with the address. */
  readonly words?: string;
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
  return empty ? { url: url.trim() } : { url: url.trim(), words: JSON.stringify(query) };
}
