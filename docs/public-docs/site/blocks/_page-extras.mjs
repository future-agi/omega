/**
 * @module blocks/_page-extras
 *
 * The page-metadata keys A4 adds (E4), rendered and checked in one place so the badge row
 * (blocks/directives/page.mjs) and any gate read them the same way. A helper; the leading
 * `_` keeps it out of the block registry.
 *
 *   applies-to=sdk,cli            chips under the title, beside the evidence badge [UX-17]
 *   status=retired                a banner above the badge row naming the replacement
 *   replaced-by=<path to .md>     the replacement, a link written relative to the page,
 *                                 like any link, so the link gate checks it [TR-11]
 *   vendor=<slug>                 integration pages; read by the vendor index, not drawn
 *   review-by=YYYY-MM-DD          read by the `stale` gate, not drawn
 *
 * Also the "New" and "Deprecated" chips (A4.5), which the sidebar and the fields tables
 * draw from changelog and `@deprecated` data.
 *
 * blocks/directives/page.mjs is not this packet's file: the lines that call
 * `pageMetaExtras` from it are listed in the B7 report.
 */

import { escapeHtml } from "../lib/html.mjs";

/** `applies-to=` surfaces and their chip text. The edition axis is `requires=`, not this. */
export const APPLIES_TO = { sdk: "SDK", cli: "CLI", chat: "Chat", web: "Web console", gateway: "Gateway" };

/** `status=` values, including A4's `retired`. */
export const STATUSES = ["ready", "stub", "retired"];

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** The surfaces of an `applies-to=` value, in the order written. */
export function appliesTo(value) {
  return String(value)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * What is wrong with the A4 keys of one page's metadata, or null. A typo in them would
 * otherwise hide a page's scope or status, so the build fails on it.
 *
 * @param {Record<string, string>} meta  parsePageMeta's result
 */
export function pageExtrasProblem(meta) {
  if (meta["applies-to"] !== undefined) {
    const surfaces = appliesTo(meta["applies-to"]);
    if (surfaces.length === 0) return `applies-to is empty: one or more of ${Object.keys(APPLIES_TO).join(", ")}`;
    const unknown = surfaces.find((surface) => !Object.hasOwn(APPLIES_TO, surface));
    if (unknown) return `applies-to=${unknown} is not one of ${Object.keys(APPLIES_TO).join(", ")}`;
    if (new Set(surfaces).size !== surfaces.length) return `applies-to=${meta["applies-to"]} names a surface twice`;
  }
  if (meta["review-by"] !== undefined && !DATE.test(meta["review-by"])) return `review-by=${meta["review-by"]} is not a date (YYYY-MM-DD)`;
  if (meta.vendor !== undefined && !SLUG.test(meta.vendor)) return `vendor=${meta.vendor} is not a lowercase slug`;
  if (meta["replaced-by"] !== undefined && meta.status !== "retired") return "replaced-by is for a retired page: add status=retired";
  if (meta.status === "retired" && !meta["replaced-by"]) return "a retired page names its replacement: replaced-by=<path to the page's .md>";
  return null;
}

/** The applies-to chips: "Applies to" and one chip per surface. */
export function appliesToChips(value) {
  const chips = appliesTo(value)
    .map((surface) => `<span class="chip-surface" data-surface="${escapeHtml(surface)}">${escapeHtml(APPLIES_TO[surface] ?? surface)}</span>`)
    .join("");
  return `<span class="applies-to"><span class="chip-label">Applies to</span> ${chips}</span>`;
}

/** Words for a page path: `../how-to/models/cap-spend.md` → "Cap spend". */
function pageWords(target) {
  const base = target.split("#")[0].replace(/\/(README|index)\.md$/i, "").split("/").filter((part) => part && part !== "..").at(-1) ?? target;
  const words = base.replace(/\.md$/i, "").replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The retired banner. `inline` is the block context's inline renderer, so the replacement
 * link goes through the link gate like every other link on the page.
 */
export function retiredBanner(meta, inline) {
  const target = meta["replaced-by"];
  const link = inline(`[${pageWords(target).replace(/[[\]]/g, "")}](${target})`);
  return (
    `<div class="retired-banner" role="note"><strong>Retired.</strong> ` +
    `This page is kept so old links still work, and it is no longer updated. Read ${link} instead.</div>`
  );
}

/**
 * The extras of one page's metadata: `badges` to add to the badge row, and `before`, HTML
 * to write above it (the retired banner). Throws with the problem when a key is invalid.
 */
export function pageMetaExtras(meta, inline) {
  const problem = pageExtrasProblem(meta);
  if (problem) throw new Error(`page metadata: ${problem}`);
  return {
    badges: meta["applies-to"] !== undefined ? [appliesToChips(meta["applies-to"])] : [],
    before: meta.status === "retired" ? retiredBanner(meta, inline) : ""
  };
}

/** The "New" (a changelog entry under 30 days old) and "Deprecated" (`@deprecated`) chips. */
export const STATUS_CHIPS = {
  new: { text: "New", title: "Added in the last 30 days (see the changelog)" },
  deprecated: { text: "Deprecated", title: "Deprecated: see Deprecations for the replacement" }
};

export function statusChip(kind, title = STATUS_CHIPS[kind]?.title) {
  const chip = STATUS_CHIPS[kind];
  if (!chip) throw new Error(`status chip: ${kind} is not one of ${Object.keys(STATUS_CHIPS).join(", ")}`);
  return `<span class="chip-status chip-${kind}" title="${escapeHtml(title)}">${chip.text}</span>`;
}
