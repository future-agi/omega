/**
 * @module blocks/directives/steps
 *
 * Numbered steps (spec 4.1, the how-to template's `## Steps`):
 *
 *   <!-- steps -->
 *   ### Install the package
 *   …
 *   ### Run it
 *   …
 *   <!-- /steps -->
 *
 * On GitHub these are ordinary headed sections. On the site they are an ordered list
 * drawn as a numbered rail. The steps split at the level of the first heading inside
 * the block (normally `###`); deeper headings stay inside their step. Headings keep
 * their ids, anchors and "On this page" entries, because each step renders through the
 * same renderer and state as the page. Anything above the first heading is an intro
 * above the list. Headings inside fences or nested containers do not split.
 *
 * Fails the build: a missing `<!-- /steps -->`, or a block with no heading to split at.
 */

import { checkAttributes, directiveError, findClose, scan } from "../_directive.mjs";

const HEADING = /^(#{1,6})\s+\S/;

export const directive = {
  names: ["steps"],
  read(ctx, parsed) {
    const { lines, index, renderBlocks } = ctx;
    checkAttributes(ctx, parsed, []);
    const close = findClose(lines, index, "steps");
    if (close < 0) throw directiveError(ctx, "<!-- steps --> has no <!-- /steps --> below it");

    let level = 0;
    const starts = [];
    scan(lines, index + 1, close, (at, line, depth) => {
      const heading = depth === 0 ? HEADING.exec(line) : null;
      if (!heading) return false;
      if (level === 0) level = heading[1].length;
      if (heading[1].length === level) starts.push(at);
      return false;
    });
    if (starts.length === 0) throw directiveError(ctx, "<!-- steps --> needs a heading (### Step title) for each step");

    const intro = renderBlocks(lines.slice(index + 1, starts[0]));
    const steps = starts
      .map((start, position) => `<li class="step">${renderBlocks(lines.slice(start, starts[position + 1] ?? close))}</li>`)
      .join("");
    return { html: `${intro ? `${intro}\n` : ""}<ol class="steps">${steps}</ol>`, next: close + 1 };
  }
};
