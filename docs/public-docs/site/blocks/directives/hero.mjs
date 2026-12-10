/**
 * @module blocks/directives/hero
 *
 * The landing header (spec 3.2):
 *
 *   <!-- hero -->
 *   # Omega
 *
 *   Build agents whose every tool call is governed, recorded and tested.
 *
 *   - [Quickstart](get-started/quickstart.md): Build and run your first agent.
 *   - [Why Omega](get-started/why-omega.md)
 *   <!-- /hero -->
 *
 * On GitHub: a title, a paragraph and a link list. On the site the block is a
 * `<div class="hero">`; a list whose every item is a single link, optionally followed by
 * `: one sentence`, becomes a row of buttons, the first one primary. The sentence is the
 * button's tooltip and accessible description, so a reader of the Markdown (and a tool that
 * turns the list into cards) gets a line of content, not a bare link. Everything else (the H1, the lead, an optional code
 * block) renders as normal Markdown inside the hero, so the H1 is still the page's
 * title and anchor, and button hrefs go through the link gate like any link.
 *
 * Fails the build: a missing `<!-- /hero -->`.
 */

import { escapeHtml } from "../../lib/html.mjs";
import { fenceOpener, isFenceCloser } from "../code.mjs";
import { checkAttributes, directiveError, findClose } from "../_directive.mjs";

const ACTION = /^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)\s*(?::\s*(\S.*?))?\s*$/;

export const directive = {
  names: ["hero"],
  read(ctx, parsed) {
    const { lines, index, options, renderBlocks, inline } = ctx;
    checkAttributes(ctx, parsed, []);
    const close = findClose(lines, index, "hero");
    if (close < 0) throw directiveError(ctx, "<!-- hero --> has no <!-- /hero --> below it");

    // Runs of lines: a run of action items becomes buttons; any other run renders as Markdown.
    const resolve = typeof options.linkResolver === "function" ? options.linkResolver : (href) => href;
    const parts = [];
    let actions = 0;
    let run = [];
    const flush = () => {
      if (run.length > 0) parts.push(renderBlocks(run));
      run = [];
    };
    const body = lines.slice(index + 1, close);
    for (let at = 0; at < body.length; at += 1) {
      const fence = fenceOpener(body[at]);
      if (fence) {
        // A fence is copied whole, so a list-looking line inside it is never a button.
        run.push(body[at]);
        while (at + 1 < body.length) {
          at += 1;
          run.push(body[at]);
          if (isFenceCloser(body[at], fence)) break;
        }
        continue;
      }
      if (!ACTION.test(body[at])) {
        run.push(body[at]);
        continue;
      }
      flush();
      const buttons = [];
      while (at < body.length && ACTION.test(body[at])) {
        const [, text, target, description] = ACTION.exec(body[at]);
        const href = resolve(target, { image: false });
        const external = /^https?:\/\//.test(href) ? ' target="_blank" rel="noopener noreferrer"' : "";
        const kind = actions === 0 ? "button primary" : "button";
        const title = description === undefined ? "" : ` title="${escapeHtml(description)}"`;
        buttons.push(href === null
          ? `<span${title}>${inline(text)}</span>`
          : `<a class="${kind}" href="${escapeHtml(href)}"${external}${title}>${inline(text)}</a>`);
        actions += 1;
        at += 1;
      }
      at -= 1;
      parts.push(`<div class="hero-actions">${buttons.join("")}</div>`);
    }
    flush();
    return { html: `<div class="hero">${parts.filter(Boolean).join("\n")}</div>`, next: close + 1 };
  }
};
