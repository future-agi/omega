/**
 * @module shell/_toc
 *
 * "On this page": the page's `##` and `###` headings, or nothing when it has none. It is
 * drawn twice, and CSS shows one (assets/css/40-toc.css):
 *
 *   - from 1,180 px, `aside.toc`, the right-hand column, with scroll-spy highlighting;
 *   - below that, `details.toc-inline`, collapsed. It is written just above `<article>`
 *     (the article holds only the page's own content, which the tests and the link gate
 *     read), and assets/js/50-toc.js moves it under the page's H1.
 */

import { escapeHtml } from "../lib/html.mjs";

function tocLinks(headings) {
  return headings
    .filter((heading) => heading.depth === 2 || heading.depth === 3)
    .map((heading) => {
      const cls = heading.depth === 3 ? ' class="d3"' : "";
      return `<a href="#${escapeHtml(heading.id)}"${cls}>${escapeHtml(heading.text)}</a>`;
    })
    .join("");
}

/** The right-hand column. */
export function tocHtml(headings) {
  const items = tocLinks(headings);
  if (!items) return "";
  return `<aside class="toc" aria-label="On this page"><div class="toc-title">On this page</div>${items}</aside>`;
}

/** The collapsed copy shown under the title on narrower screens. */
export function tocInlineHtml(headings) {
  const items = tocLinks(headings);
  if (!items) return "";
  return `<details class="toc-inline"><summary>On this page</summary><nav aria-label="On this page">${items}</nav></details>`;
}
