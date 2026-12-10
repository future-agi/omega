/**
 * @module blocks
 *
 * The block registry and the loop that renders a document's lines with it.
 *
 * Every module in this directory (see lib/discover.mjs for which) exports a `block`:
 *
 *   export const block = {
 *     name: "table",       // for messages
 *     order: 50,           // lower orders are tried first; two blocks may not share one
 *     read(ctx) { ... }    // null: not mine. Otherwise { html, next, pending? }
 *   };
 *
 * The loop skips blank lines, then offers the line at `ctx.index` to each block in
 * order; the first that returns a result wins:
 *
 *   - `html`: the block's HTML, or null to emit nothing (a dropped comment);
 *   - `next`: the index of the first line the block did not consume. It must move
 *     forward, unless the block rewrote `ctx.lines[ctx.index]` (a comment with text
 *     after its `-->` hands that text back to the loop that way);
 *   - `pending`: provenance markers for the NEXT block (see blocks/comment.mjs).
 *     Markers survive only until the next non-blank line: whichever block reads that
 *     line receives them as `ctx.provenance`, and they are gone afterwards.
 *
 * `ctx` holds: `lines` (the document's lines; a block may rewrite lines it consumed),
 * `index`, `line` (= lines[index]), `options` (renderMarkdown's options: linkResolver,
 * sourceResolver), `state` (`headings` collected so far and the `slug` generator, shared
 * with nested renders), `provenance` (markers stacked above this line, or null),
 * `renderBlocks(lines)` (renders nested lines with the same options and state), and
 * `inline(text)` (inline spans through the link resolver).
 *
 * The paragraph block is the fallback: it reads any line nothing else claimed. Rendered
 * blocks are joined with "\n".
 */

import { assertUnique, discover } from "../lib/discover.mjs";
import { renderInline } from "./_inline.mjs";

const entries = await discover(new URL(".", import.meta.url), "block", { ordered: true });
for (const { file, value } of entries) {
  if (typeof value.read !== "function") throw new Error(`${file}: block.read must be a function`);
}
assertUnique(entries, (block) => block.order, "block order");
assertUnique(entries, (block) => block.name, "block name");

/** The blocks, in the order the loop tries them. */
export const BLOCKS = entries.map((entry) => entry.value);

/**
 * Render a document's lines to HTML.
 *
 * @param {string[]} lines
 * @param {object} options  renderMarkdown's options
 * @param {{ headings: any[], slug: (text: string) => string }} state
 */
export function renderBlocks(lines, options, state) {
  const out = [];
  let index = 0;
  let pending = null; // provenance markers (stacked, in order) waiting for the next block

  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const ctx = {
      lines,
      index,
      line,
      options,
      state,
      provenance: pending,
      renderBlocks: (nested) => renderBlocks(nested, options, state),
      inline: (text) => renderInline(text, options)
    };
    pending = null;

    let result = null;
    for (const block of BLOCKS) {
      result = block.read(ctx);
      if (result) break;
    }
    if (!result) throw new Error(`no block reads line ${index + 1}: ${JSON.stringify(line)}`);
    if (result.html !== null && result.html !== undefined) out.push(result.html);
    pending = result.pending ?? null;
    index = result.next;
  }

  return out.join("\n");
}
