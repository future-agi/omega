/**
 * @module emit/_llms
 *
 * The pieces the llms files are made of (emit/llms.mjs writes them, emit/llms-map.mjs
 * and emit/agent-rules.mjs reuse them): one index line per page, a page's block in a
 * full-text file, and fitting an index under its byte cap. A helper the emitters share.
 *
 * Every file lives at the site root, so one rendering of each twin body serves them all
 * (`twin(page, "llms.txt")`: links relative to the root, or absolute under an absolute
 * `--base-url`).
 */

import { agentContext, pageTags } from "./_agent.mjs";
import { indexLeadSentence, toLines } from "./_source.mjs";
import { LEAD_SUMMARIES } from "./_summaries.mjs";
import { indexTitle } from "./_titles.mjs";
import { twinRenderer } from "./_twin.mjs";
import { siteHref } from "./_urls.mjs";
import { frontmatter } from "./skills-index.mjs";

export const KB = 1024;
/** Byte caps (docs spec A4.6 item 2, A4-CR2 AR-24). Over a cap is a warning; the llms-contract gate blocks. */
export const CAPS = {
  "llms.txt": 50 * KB,
  "llms-small.txt": 100 * KB,
  "llms-omega.txt": 100 * KB,
  "llms-map.txt": 150 * KB,
  "OMEGA-RULES.md": 8 * KB,
  fullSection: 1.5 * KB * KB,
  fullSite: 4 * KB * KB
};

export const oneLine = (text) => String(text).replace(/\s+/g, " ").trim();
export const linkText = (text) => oneLine(text).replace(/([[\]\\])/g, "\\$1");

/** `text` cut to at most `max` characters, at a space when one is near, with an ellipsis. */
export function clip(text, max) {
  if (text.length <= max) return text;
  if (max <= 1) return "";
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const bodies = new WeakMap();

/** Per build: each page's twin body as written at the site root, and its lead sentence. */
export function llmsPages(site) {
  if (bodies.has(site)) return bodies.get(site);
  const { twin } = twinRenderer(site);
  const cache = new Map();
  const body = (page) => {
    if (!cache.has(page.slug)) {
      const text = twin(page, "llms.txt");
      const description = frontmatter(page.markdown)?.description?.trim() || LEAD_SUMMARIES[page.slug];
      cache.set(page.slug, { text, lead: indexLeadSentence(toLines(text), description) });
    }
    return cache.get(page.slug);
  };
  const value = { body, href: (page, anchor = "") => `${siteHref("llms.txt", `${page.slug}.md`, site.config.baseUrl)}${anchor}` };
  bodies.set(site, value);
  return value;
}

/** A root-level file's URL as written in another root-level file. */
export const rootHref = (site, file) => siteHref("llms.txt", file, site.config.baseUrl);

/**
 * `- [Title](page.md): lead [tags]`, the lead at most `leadMax` characters; `withTags: false` leaves the tags out.
 * A title another page shares carries its sidebar group (emit/_titles.mjs `indexTitle`).
 */
export function indexLine(site, page, leadMax = Infinity, withTags = true) {
  const { body, href } = llmsPages(site);
  const lead = clip(body(page).lead, leadMax);
  const tags = withTags ? pageTags(agentContext(site).meta(page)) : "";
  const tail = [lead, tags].filter(Boolean).join(" ");
  return `- [${linkText(indexTitle(site, page))}](${href(page)})${tail ? `: ${tail}` : ""}`;
}

/**
 * The share of an index file's cap left free when its pages are packed into it: llms.txt lists
 * pages only while they fit in the rest, and each section index part is packed to the rest, so
 * a page added later fits without cutting any lead.
 */
export const ROOM = 0.15;

/** The bytes an index file with byte cap `cap` is packed to (see ROOM). */
export const packTarget = (cap) => Math.floor(cap * (1 - ROOM));

/** A byte count written out in full, `51,200 bytes`. */
export const byteCount = (count) => `${count.toLocaleString("en-US")} bytes`;

/** Leads shorter than this say too little to keep: an index that cannot fit them drops them. */
export const MIN_LEAD = 40;

/**
 * The longest lead length (up to 300) at which `render(leadMax)` fits in `cap` bytes, and
 * the text it renders. Leads shrink evenly before any page is left out: every page keeps
 * its line. When the leads would have to be shorter than MIN_LEAD, they are dropped
 * (`render(0)`): a title says more than four letters and an ellipsis. If even that does not
 * fit, the text is returned over its cap (and recorded so).
 */
export function fitLeads(render, cap) {
  const full = render(300);
  if (Buffer.byteLength(full, "utf8") <= cap) return full;
  let low = 0;
  let high = 300;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(render(middle), "utf8") <= cap) low = middle;
    else high = middle - 1;
  }
  return render(low >= MIN_LEAD ? low : 0);
}

/**
 * `items` cut into `count` runs in order, each about the same total `weight` (no run empty
 * while there are items to fill it).
 */
export function balancedRuns(items, count, weight) {
  const weights = items.map(weight);
  const total = weights.reduce((sum, value) => sum + value, 0);
  const runs = [];
  let start = 0;
  let before = 0;
  for (let run = 1; run < count; run += 1) {
    const target = (total * run) / count;
    let end = start;
    // At least one item each, and leave one for every run after this one.
    const last = items.length - (count - run);
    while (end < last && (end === start || before + weights[end] / 2 <= target)) {
      before += weights[end];
      end += 1;
    }
    runs.push(items.slice(start, end));
    start = end;
  }
  runs.push(items.slice(start));
  return runs;
}

/** One page as a block of a full-text file: a rule, its title, `URL:` (its twin) and `Canonical:`, then the body. */
export function fullBlock(site, page) {
  const { body, href } = llmsPages(site);
  const context = agentContext(site);
  const { evidence } = context.meta(page);
  const lines = toLines(body(page).text);
  const heading = [`URL: ${href(page)}`, `Canonical: ${context.canonical(page)}${evidence ? ` · evidence ${evidence}` : ""}`];
  const titled = lines.length > 0 && /^#\s/.test(lines[0]);
  const rest = titled ? lines.slice(1) : lines;
  return ["---", "", titled ? lines[0] : `# ${page.title}`, "", ...heading, ...(rest[0] === "" ? [] : [""]), ...rest, ""].join("\n");
}

/**
 * Split page blocks into files of at most `cap` bytes each (a page is never split). Returns
 * the parts' block lists; a single page over the cap gets a part of its own.
 */
export function splitBlocks(blocks, cap, headerBytes = 0) {
  const parts = [];
  let current = [];
  let bytes = headerBytes;
  for (const block of blocks) {
    const size = Buffer.byteLength(block, "utf8") + 1;
    if (current.length > 0 && bytes + size > cap) {
      parts.push(current);
      current = [];
      bytes = headerBytes;
    }
    current.push(block);
    bytes += size;
  }
  if (current.length > 0 || parts.length === 0) parts.push(current);
  return parts;
}
