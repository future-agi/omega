/**
 * @module harness-os/deliverables/site/links
 *
 * Which part of a made site a link leads to, and the name (`id`) that part has in the page. The prompt lets the model
 * name each part and link to that name. A model may still link to a name that no part has, and a site saved before
 * parts had names holds only the links. So the names and the links are matched here, for the whole site at once: every
 * link inside the site ends at a part that is there. A pure function of the spec, like the renderer that uses it.
 */

import { sectionDomId } from "./normalize.js";
import type { SiteLink, SiteSection, SiteSectionKind, SiteSpec } from "./types.js";

/** Where a link stands: the page and the place of its section there. The menu stands on no page. */
export interface SitePlace {
  readonly page: number;
  readonly index: number;
}

export interface SiteLinks {
  /** The name of a part: safe in HTML and in an address, and used once in the site. */
  id(place: SitePlace): string;
  /** Where a link leads. Addresses outside of the site stay as they are. */
  href(link: SiteLink, from?: SitePlace): string;
}

interface Part extends SitePlace {
  readonly section: SiteSection;
}

/** The plain names a link uses for a kind of part that has no name of its own. The prompt asks for the first of each. */
const KIND_NAMES: Readonly<Record<SiteSectionKind, readonly string[]>> = {
  hero: ["hero", "top", "home"],
  features: ["features", "services", "service", "benefits", "products"],
  gallery: ["gallery", "photos", "portfolio", "work"],
  cta: ["contact", "cta", "book", "booking", "order", "join", "signup", "start"],
  text: ["text", "about", "details", "story", "info", "faq"],
  footer: ["footer"],
};

/** Words that say nothing about the part they lead to. */
const PLAIN_WORDS = new Set(
  "the and for our you your with from this that see get all how why more what learn view show find".split(
    " ",
  ),
);

/** Text as a name: lower-case letters and digits of any language, joined by "-". "" when nothing is left. */
export function anchorName(text: string): string {
  const name = text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-");
  return [...name.replace(/^-/, "")].slice(0, 64).join("").replace(/-$/, "");
}

export function siteLinks(spec: SiteSpec): SiteLinks {
  const parts: Part[] = spec.pages.flatMap((page, index) =>
    page.sections.map((section, i) => ({ page: index, index: i, section })),
  );
  const names = new Map<Part, string>();
  const taken = new Set<string>();
  const give = (part: Part, name: string): void => {
    let free = name;
    for (let n = 2; taken.has(free); n += 1) free = `${name}-${n}`;
    taken.add(free);
    names.set(part, free);
  };

  // A name the part has stays. The others take the name that the first link to them uses, or keep their number.
  for (const part of parts) {
    const own = anchorName(part.section.id ?? "");
    if (own !== "") give(part, own);
  }
  for (const { link, from } of allLinks(spec)) {
    const target = insideTarget(spec, parts, link, from);
    if (target === undefined || target.name === "") continue;
    const part = named(partsNear(parts, target.page ?? from?.page), target.name, link.label, from);
    if (part !== undefined && !names.has(part)) give(part, target.name);
  }
  for (const part of parts) {
    if (!names.has(part)) give(part, sectionDomId(part.page, part.index));
  }

  return {
    id: ({ page, index }) =>
      names.get(parts.find((part) => part.page === page && part.index === index)!)!,
    href(link, from) {
      const href = link.href ?? "#";
      const target = insideTarget(spec, parts, link, from);
      if (target === undefined) return href;
      if (target.page !== undefined && target.name === "")
        return `#${spec.pages[target.page]!.path}`;
      const near = partsNear(parts, target.page ?? from?.page);
      const part = named(near, target.name, link.label, from) ?? closing(near, from);
      return part === undefined ? href : `#${names.get(part)!}`;
    },
  };
}

function allLinks(spec: SiteSpec): { readonly link: SiteLink; readonly from?: SitePlace }[] {
  return [
    ...spec.nav.map((link) => ({ link })),
    ...spec.pages.flatMap((page, index) =>
      page.sections.flatMap((section, i) =>
        linksOf(section).map((link) => ({ link, from: { page: index, index: i } })),
      ),
    ),
  ];
}

function linksOf(section: SiteSection): readonly SiteLink[] {
  const links =
    section.kind === "hero"
      ? [section.primaryCta, section.secondaryCta]
      : section.kind === "cta"
        ? [section.cta]
        : section.kind === "footer"
          ? (section.columns ?? []).flatMap((column) => column.links)
          : [];
  return links.filter((link): link is SiteLink => link !== undefined);
}

/**
 * The page or the name inside this site that an address means; undefined for every other address. A path without "#"
 * is one of the site's pages or somebody's real address, so it counts only when the site has that page. A name that no
 * section has, but another page of the site has, means that page.
 */
function insideTarget(
  spec: SiteSpec,
  parts: readonly Part[],
  link: SiteLink,
  from: SitePlace | undefined,
): { readonly page?: number; readonly name: string } | undefined {
  const href = (link.href ?? "#").trim();
  if (!/^#|^\/(?!\/)/.test(href)) return undefined;
  const [path = "", ...rest] = decoded(href.replace(/^#/, "")).split("#");
  const page = spec.pages.findIndex((entry) => anchorName(entry.path) === anchorName(path));
  if (!path.startsWith("/")) {
    const name = anchorName(path);
    const isPage = name !== "" && page >= 0 && page !== from?.page;
    return isPage && exactly(otherParts(parts, from), name) === undefined
      ? { page, name: "" }
      : { name };
  }
  if (page >= 0) return { page, name: anchorName(rest.join("-")) };
  return href.startsWith("#") ? { name: anchorName(path) } : undefined;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The parts of one page first: a name that two pages have means the one beside the link. */
function partsNear(parts: readonly Part[], page = 0): readonly Part[] {
  return [
    ...parts.filter((part) => part.page === page),
    ...parts.filter((part) => part.page !== page),
  ];
}

/** The parts without the one that the link stands in: a link to its own section would do nothing. */
function otherParts(parts: readonly Part[], from: SitePlace | undefined): readonly Part[] {
  return parts.filter((part) => part.page !== from?.page || part.index !== from.index);
}

/** The part that has this name, or this number. */
function exactly(parts: readonly Part[], name: string): Part | undefined {
  return (
    parts.find((part) => anchorName(part.section.id ?? "") === name) ??
    parts.find((part) => sectionDomId(part.page, part.index) === name)
  );
}

/** The part that a name means, or else the words of the link; undefined when none fits. */
function named(
  parts: readonly Part[],
  name: string,
  label: string,
  from: SitePlace | undefined,
): Part | undefined {
  const others = otherParts(parts, from);
  const exact = name === "" ? undefined : exactly(others, name);
  if (exact !== undefined) return exact;
  const body = others.filter(({ section }) => section.kind !== "hero" && section.kind !== "footer");
  const asked = wordsOf(name);
  const said = wordsOf(label);
  const ofKind = (names: (kind: SiteSectionKind) => readonly string[]): Part | undefined => {
    const all = others.filter(({ section }) => names(section.kind).includes(name));
    const beside = all.filter((part) => part.page === all[0]!.page);
    return best(beside, (part) => hits([...asked, ...said], textOf(part.section))) ?? beside[0];
  };
  return (
    ofKind((kind) => (kind === "hero" ? KIND_NAMES.hero : KIND_NAMES[kind].slice(0, 1))) ??
    best(body, (part) => whole(asked, titleOf(part.section))) ??
    best(body, (part) => whole(said, titleOf(part.section))) ??
    ofKind((kind) => KIND_NAMES[kind]) ??
    best(body, (part) => hits([...asked, ...said], textOf(part.section)))
  );
}

/** Where a link goes that names nothing on the site: the call to action, else the end of the page. */
function closing(parts: readonly Part[], from: SitePlace | undefined): Part | undefined {
  const here = parts.filter((part) => part.page === parts[0]?.page);
  const others = otherParts(here, from);
  return (
    others.find(({ section }) => section.kind === "cta") ??
    others.find(({ section }) => section.kind === "footer") ??
    others[0] ??
    here[0]
  );
}

// --- words ------------------------------------------------------------------

function best(parts: readonly Part[], score: (part: Part) => number): Part | undefined {
  let found: Part | undefined;
  let most = 0;
  for (const part of parts) {
    const points = score(part);
    if (points > most) [found, most] = [part, points];
  }
  return found;
}

function titleOf(section: SiteSection): string {
  return section.kind === "hero" || section.kind === "footer" ? "" : (section.title ?? "");
}

function textOf(section: SiteSection): string {
  const more =
    section.kind === "features"
      ? section.features.map((card) => card.title)
      : section.kind === "gallery"
        ? section.items.map((item) => item.title ?? "")
        : section.kind === "text"
          ? section.blocks.map((block) => block.heading ?? "")
          : [];
  return [titleOf(section), ...more].join(" ");
}

function wordsOf(text: string): string[] {
  return anchorName(text)
    .split("-")
    .filter((word) => !PLAIN_WORDS.has(word) && (word.length > 2 || /[^a-z0-9]/.test(word)));
}

/** How many of the words a text has. */
function hits(words: readonly string[], text: string): number {
  const there = wordsOf(text);
  return new Set(words.filter((word) => there.some((other) => sameWord(word, other)))).size;
}

/** The same, but nothing when one of the words is missing. */
function whole(words: readonly string[], text: string): number {
  const found = hits(words, text);
  return found === new Set(words).size ? found : 0;
}

/** "price" is "prices" and "book" is "booking", but "contact" is not "container" and "care" is not "careers". */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const more = long.length - short.length;
  if (short.length < 4 || more > 3 || (more === 3 && !long.endsWith("ing"))) return false;
  return long.startsWith(short.slice(0, Math.max(4, short.length - 1)));
}
