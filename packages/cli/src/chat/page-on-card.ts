/**
 * What the card about a step in Omega's browser says of the page there: which one it is, by its title and its address.
 * Each step is another act, so its card offers no more than this one time.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtInToolCallName, type ToolApprovalRequest } from "@omega/core";
import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
import { BROWSER_ACTING_TOOLS } from "./browser-acting-tools.js";
import type { CardYes } from "./types.js";

/** Where the browser was after its last step. */
export interface SeenPage {
  readonly url: string;
  readonly title: string;
}

/** Undefined when the result does not say where the browser is: then no card names a place. */
export function pageOfResult(content: unknown): SeenPage | undefined {
  if (typeof content !== "object" || content === null) return undefined;
  const { url, title } = {
    url: ownField(content as { readonly url?: unknown }, "url"),
    title: ownField(content as { readonly title?: unknown }, "title"),
  };
  if (typeof url !== "string" || !URL.canParse(url) || url.startsWith("about:")) return undefined;
  return { url, title: typeof title === "string" ? title : "" };
}

export interface PageInWords {
  /** Behind "click “C” on ": `shop.example`, `your page js/quiz.html`. */
  readonly place: string;
  /** What people know it by: its title and its address. */
  readonly line: string;
}

/** Longer ones are cut, and say so. */
const TITLE_AT_MOST = 80;
const ADDRESS_AT_MOST = 300;
const cut = (text: string, most: number): string =>
  text.length > most ? `${text.slice(0, most - 1)}…` : text;
/** The page chooses its title, so it stands in marks that nothing in it can end. */
const titled = (title: string): string => {
  const words = regExpReplace(title.trim(), /[“”„‟«»]/gu, '"').replace(/\s+/gu, " ");
  return words === "" ? "" : `“${cut(words, TITLE_AT_MOST)}”, `;
};
const HERE = /^(?:localhost|.+\.localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)$/iu;

export function pageInWords({ url, title }: SeenPage, root: string | undefined): PageInWords {
  const at = new URL(url);
  if (at.protocol === "http:" || at.protocol === "https:") {
    // What stands behind the question mark can be a key.
    const address = `${at.origin}${at.pathname}${at.search === "" ? "" : "?…"}`;
    const here = HERE.test(at.hostname) ? ", on this computer" : "";
    return { place: at.host, line: `${titled(title)}${cut(address, ADDRESS_AT_MOST)}${here}` };
  }
  const file = fileOf(url);
  if (file === undefined)
    return { place: "a web page", line: `${titled(title)}${cut(url, ADDRESS_AT_MOST)}` };
  const inside = belowRoot(root, file);
  return {
    place: inside === undefined ? "a page on this computer" : `your page ${inside}`,
    line: `${titled(title)}${inside ?? file}, a file on this computer`,
  };
}

function fileOf(url: string): string | undefined {
  try {
    return url.startsWith("file:") ? fileURLToPath(url) : undefined;
  } catch {
    return undefined;
  }
}
const realPath = (file: string): string | undefined => {
  try {
    return realpathSync.native(file);
  } catch {
    return undefined;
  }
};
/** `js/quiz.html` for a file of the open folder. */
function belowRoot(root: string | undefined, file: string): string | undefined {
  const [top, real] = [root === undefined ? undefined : realPath(root), realPath(file)];
  if (top === undefined || real === undefined) return undefined;
  const name = path.relative(top, real);
  return name === "" || name.startsWith("..") || path.isAbsolute(name)
    ? undefined
    : name.split(path.sep).join("/");
}

const STEPS: Readonly<Record<string, string>> = {
  browser_click: "go on with this click",
  browser_press_key: "go on with this key",
  browser_type: "go on with this text",
  browser_fill_form: "send this form",
};
/** What the browser finds at a thing before it touches it (consequential-action.ts of the browser package), for a person. */
const FOUND: readonly (readonly [found: RegExp, words: string])[] = [
  [/^submit control$/u, "it sends a form"],
  [/^form with a password field$/u, "the form has a password in it"],
  [/^form with a card field.*$/u, "the form has fields for a payment card"],
  [/^name matches "(\w+)"$/u, "its name says “$1”"],
  [/^target could not be checked$/u, "Omega could not check what it does"],
];

/** The second question about a step, when the browser has seen that it sends, pays or deletes something. */
export function goesOnInWords({
  tool,
  reason,
  origin,
}: {
  readonly tool: string;
  readonly reason: string;
  readonly origin?: string;
}): CardYes {
  const place = origin !== undefined && URL.canParse(origin) ? ` on ${new URL(origin).host}` : "";
  const why = reason.split("; ").map((part) => {
    const [found, words] = FOUND.find(([one]) => regExpTest(one, part)) ?? [];
    return found === undefined ? part : regExpReplace(part, found, words!);
  });
  return {
    title: `${STEPS[tool] ?? "go on with this step"}${place}`,
    isSaid: true,
    because: why.join(" and "),
  };
}

/** Steps whose address does not stand in the call: a saved yes to one would count on every page there is, for good. */
export function isStepOnAPage(request: ToolApprovalRequest): boolean {
  const tool = builtInToolCallName(request) ?? "";
  const address: unknown = ownField(request.arguments ?? {}, "url");
  return (BROWSER_ACTING_TOOLS as readonly string[]).includes(tool) && typeof address !== "string";
}
