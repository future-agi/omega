/**
 * @module markdown
 *
 * A dependency-free renderer for the Markdown subset these docs actually use:
 * ATX headings, fenced code, GFM pipe tables, bullet/ordered lists, blockquotes,
 * horizontal rules, paragraphs, HTML comments, and inline code/link/emphasis.
 *
 * This module is the entry point; the work is done by the block registry in
 * `blocks/` (one module per block type, discovered, tried in `order`), with inline
 * spans in `blocks/_inline.mjs`, heading ids in `lib/slug.mjs`, highlighting in
 * `highlight/` and diagrams in `diagram/`.
 *
 * It is deliberately NOT a general CommonMark implementation. It covers what the
 * site's sources contain and throws nothing away silently: anything it does not
 * recognise is emitted as an escaped paragraph, so a rendering gap shows up as
 * visible text rather than as a missing section. HTML comments are the one thing
 * it drops, because they are invisible on GitHub too.
 *
 * Every link and image it emits goes through `options.linkResolver`, so the
 * caller sees (and can check) exactly the hrefs that reach the page. Provenance
 * comments (`<!-- include: path#L1-L9 -->`, `<!-- verified-by: script -->`)
 * caption the fenced block that follows them, through `options.sourceResolver`.
 *
 * Heading ids follow GitHub's slug rules, including the `-1`, `-2` suffixes for
 * repeated headings, so `page.md#anchor` links written against GitHub resolve in
 * the generated site without a second convention.
 */

import { matchBadgeToChips } from "./blocks/_badges.mjs";
import { renderBlocks } from "./blocks/index.mjs";
import { createSlugger } from "./lib/slug.mjs";

export { escapeHtml } from "./lib/html.mjs";
export { createSlugger, headingText, slugify } from "./lib/slug.mjs";
export { renderInline } from "./blocks/_inline.mjs";

/**
 * Render a Markdown document.
 *
 * @param {string} source
 * @param {{ linkResolver?: (href: string, hints: { image: boolean }) => string | null,
 *           sourceResolver?: (kind: "include" | "verified-by", target: string) => string | null }} [options]
 * @returns {{ html: string, headings: Array<{ depth: number, text: string, id: string }>, anchors: string[] }}
 */
export function renderMarkdown(source, options = {}) {
  const state = { headings: [], anchors: [], slug: createSlugger() };
  const html = renderBlocks(source.replace(/\r\n/g, "\n").split("\n"), options, state);
  const ids = new Set(state.headings.map((heading) => heading.id));
  for (const id of state.anchors) {
    if (ids.has(id)) throw new Error(`duplicate anchor id #${id}: each raw anchor must be distinct from every heading and raw anchor on the page`);
    ids.add(id);
  }
  // The page badge says what the page's Tested chips say (blocks/_badges.mjs matchBadgeToChips).
  return { html: options.stamp ? matchBadgeToChips(html) : html, headings: state.headings, anchors: state.anchors };
}
