/**
 * @module blocks/directives/learn
 *
 * The "You will learn" box of the tutorial template (A4 E7) and the learning path:
 *
 *   <!-- learn -->
 *   - How a run moves from the model to a tool and back
 *   - How to read the trace of a run
 *   <!-- /learn -->
 *
 * On GitHub the comments vanish and a plain list is left. On the site the list sits in a
 * box headed "You will learn". The content must be one list (bullet or numbered): the box
 * promises outcomes, so prose or code inside it fails the build rather than render as
 * something the template does not describe.
 *
 * Fails the build: a missing `<!-- /learn -->`, an attribute, or content that is not a
 * single list.
 */

import { checkAttributes, contentLines, directiveError, findClose } from "../_directive.mjs";

const ITEM = /^\s*([-*]|\d+\.)\s+\S/;

export const directive = {
  names: ["learn"],
  read(ctx, parsed) {
    const { lines, index, renderBlocks } = ctx;
    checkAttributes(ctx, parsed, []);
    const close = findClose(lines, index, "learn");
    if (close < 0) throw directiveError(ctx, "<!-- learn --> has no <!-- /learn --> below it");
    const inner = lines.slice(index + 1, close);
    const content = contentLines(inner);
    if (content.length === 0 || !ITEM.test(content[0]) || content.some((line) => !ITEM.test(line) && !/^\s{2,}\S/.test(line))) {
      throw directiveError(ctx, "<!-- learn --> holds one list: - what the reader will learn, one item per line");
    }
    const html =
      `<div class="learn" role="note" aria-label="You will learn">` +
      `<p class="learn-title">You will learn</p>${renderBlocks(inner)}</div>`;
    return { html, next: close + 1 };
  }
};
