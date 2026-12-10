/**
 * @module blocks/details
 *
 * Collapsible sections, and the Source blocks that hold citations (spec 0.6): the one
 * piece of raw HTML the site accepts, because GitHub renders it natively.
 *
 *   <details><summary>Source</summary>
 *
 *   - `packages/core/src/models.ts:683`
 *
 *   </details>
 *
 * `<details>` (or `<details open>`) starts a line, with its `<summary>…</summary>` on the
 * same line or the next non-blank one; `</details>` sits on a line of its own. The body
 * renders as nested Markdown, so headings inside are anchors. Nested `<details>` pair
 * up, and a `</details>` inside a code fence is text. With no summary the label is
 * "Details". The client script opens a `<details>` when the URL's #hash points inside
 * it. A `<details>` line can end a paragraph, as on GitHub (blocks/paragraph.mjs), so a
 * Source block may sit directly under the prose it cites. A missing `</details>`, one
 * that closes nothing, and a `<details …>` or `</details>` line in any other shape
 * (attributes, text after the tag) fail the build rather than vanish.
 */

import { directiveError, scan } from "./_directive.mjs";

const OPEN = /^\s*<details(\s+open)?\s*>\s*(?:<summary>(.*)<\/summary>\s*)?$/i;
const SUMMARY = /^\s*<summary>(.*)<\/summary>\s*$/i;
const CLOSE = /^\s*<\/details>\s*$/i;

export const block = {
  name: "details",
  order: 80,
  read(ctx) {
    const { lines, index, line, renderBlocks, inline } = ctx;
    if (/^\s*<\/details\b/i.test(line)) {
      throw directiveError(ctx, CLOSE.test(line) ? "</details> closes nothing: there is no open <details> above it" : "</details> must be alone on its line");
    }
    if (!/^\s*<details\b/i.test(line)) return null;
    const open = OPEN.exec(line);
    if (!open) {
      throw directiveError(ctx, `write <details> or <details open>, optionally followed by <summary>…</summary>, alone on its line, not ${JSON.stringify(line.trim())}`);
    }

    let summary = open[2];
    let start = index + 1;
    if (summary === undefined) {
      let at = start;
      while (at < lines.length && lines[at].trim() === "") at += 1;
      const next = at < lines.length ? SUMMARY.exec(lines[at]) : null;
      if (next) {
        summary = next[1];
        start = at + 1;
      }
    }

    let close = -1;
    scan(lines, start, lines.length, (at, text, depth) => {
      if (depth === -1 && CLOSE.test(text)) {
        close = at;
        return true;
      }
      return false;
    });
    if (close < 0) throw directiveError(ctx, "<details> has no </details> on a line of its own below it");

    const label = summary === undefined || summary.trim() === "" ? "Details" : inline(summary.trim());
    const html =
      `<details class="details"${open[1] ? " open" : ""}><summary>${label}</summary>` +
      `<div class="details-body">${renderBlocks(lines.slice(start, close))}</div></details>`;
    return { html, next: close + 1 };
  }
};
