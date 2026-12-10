/**
 * @module blocks/heading
 *
 * ATX headings (`#` to `######`). An optional closing run of `#`s is not part of the
 * text. Each heading gets a GitHub-compatible id (lib/slug.mjs), a self-link, and an
 * entry in `state.headings`, which feeds the link gate's anchor checks, the page's
 * "On this page" list and the search index.
 */

import { escapeHtml } from "../lib/html.mjs";
import { headingText } from "../lib/slug.mjs";

export const block = {
  name: "heading",
  order: 30,
  read({ index, line, state, inline }) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) return null;
    const depth = heading[1].length;
    const text = heading[2].replace(/\s+#+\s*$/, "").trim();
    const plain = headingText(text);
    const id = state.slug(plain);
    state.headings.push({ depth, text: plain, id });
    const html =
      `<h${depth} id="${escapeHtml(id)}">` +
      `<a class="anchor" href="#${escapeHtml(id)}" aria-label="Link to this section">#</a>` +
      `${inline(text)}</h${depth}>`;
    return { html, next: index + 1 };
  }
};
