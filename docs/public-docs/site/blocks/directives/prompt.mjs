/**
 * @module blocks/directives/prompt
 *
 * A copyable prompt for a coding agent (spec 3.9 and 4.1):
 *
 *   <!-- prompt: Migrate this project from LangChain to Omega -->
 *   ```text
 *   Search the project for createAgent, interrupt( and MemorySaver …
 *   ```
 *
 * On GitHub: a code block. On the site: a titled box with a "Copy prompt" button. The
 * fence (and any provenance marker between the directive and it) renders through the
 * normal code block, so captions and highlighting apply as anywhere else; this block
 * only wraps it. The button starts `hidden`: the code block's own copy button works
 * without the client script, and the script swaps one for the other.
 *
 * Fails the build: no title, or no fence below the directive.
 */

import { escapeHtml } from "../../lib/html.mjs";
import { fenceOpener, isFenceCloser } from "../code.mjs";
import { directiveError, isProvenanceMarker } from "../_directive.mjs";

export const directive = {
  names: ["prompt"],
  read(ctx, parsed) {
    const { lines, index, renderBlocks, inline } = ctx;
    if (!parsed.colon || parsed.text === "") throw directiveError(ctx, "<!-- prompt --> needs a title: <!-- prompt: What the prompt does -->");

    let at = index + 1;
    while (at < lines.length && (lines[at].trim() === "" || isProvenanceMarker(lines[at]))) at += 1;
    const fence = at < lines.length ? fenceOpener(lines[at]) : null;
    if (!fence) throw directiveError(ctx, `<!-- prompt: ${parsed.text} --> needs a code fence directly below it`);
    let end = at + 1;
    while (end < lines.length && !isFenceCloser(lines[end], fence)) end += 1;

    const html =
      `<div class="prompt" role="group" aria-label="${escapeHtml(`Prompt: ${parsed.text}`)}">` +
      `<div class="prompt-head"><span class="prompt-title">${inline(parsed.text)}</span>` +
      `<button class="prompt-copy" type="button" hidden>Copy prompt</button></div>` +
      `${renderBlocks(lines.slice(index + 1, end + 1))}</div>`;
    return { html, next: end + 1 };
  }
};
