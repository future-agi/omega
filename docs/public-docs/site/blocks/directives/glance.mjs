/**
 * @module blocks/directives/glance
 *
 * The "At a glance" header box of the core-component template (A4 E6, DP-08): a short
 * list of `Label: value` items.
 *
 *   <!-- glance -->
 *   - Import: `import { tool } from "@omega/sdk"`
 *   - Package: `@omega/sdk`
 *   - Evidence: ci-replay
 *   - Requires: hosted
 *   - Try it: `pnpm docs:snippets`
 *   - Errors: [Tool errors](../reference/errors/tools.md)
 *   <!-- /glance -->
 *
 * On GitHub the comments vanish and the list reads as a list. On the site it is a
 * key-value box (`<dl>`). Two values are drawn as the badges the rest of the site uses:
 * an `Evidence:` value that is an evidence class (blocks/_badges.mjs) and a `Requires:
 * hosted`. Every other value renders as inline Markdown, so links go through the link
 * gate as anywhere else.
 *
 * Fails the build: a missing `<!-- /glance -->`, an attribute, a line that is not a list
 * item, or an item with no `Label:`.
 */

import { eePill, EVIDENCE, evidenceBadge, REQUIRES } from "../_badges.mjs";
import { checkAttributes, contentLines, directiveError, findClose } from "../_directive.mjs";

const ITEM = /^\s*[-*]\s+(?:\*\*([^*]+?):?\*\*:?|([^:`[\]]+?):)\s+(.+)$/;

/** The value cell: a badge for a known evidence class or requirement, else inline Markdown. */
function valueHtml(label, value, inline) {
  const plain = value.trim().replace(/^`(.*)`$/, "$1");
  if (/^evidence$/i.test(label) && Object.hasOwn(EVIDENCE, plain)) return evidenceBadge(plain);
  if (/^requires$/i.test(label) && Object.hasOwn(REQUIRES, plain)) return eePill();
  return inline(value);
}

export const directive = {
  names: ["glance"],
  read(ctx, parsed) {
    const { lines, index, inline } = ctx;
    checkAttributes(ctx, parsed, []);
    const close = findClose(lines, index, "glance");
    if (close < 0) throw directiveError(ctx, "<!-- glance --> has no <!-- /glance --> below it");
    const rows = contentLines(lines.slice(index + 1, close)).map((line) => {
      const item = ITEM.exec(line);
      if (!item) throw directiveError(ctx, `<!-- glance --> items are "- Label: value", not ${JSON.stringify(line.trim())}`);
      const label = (item[1] ?? item[2]).trim();
      return `<div class="glance-row"><dt>${inline(label)}</dt><dd>${valueHtml(label, item[3], inline)}</dd></div>`;
    });
    if (rows.length === 0) throw directiveError(ctx, "<!-- glance --> is empty: add - Label: value items");
    return { html: `<dl class="glance" aria-label="At a glance">${rows.join("")}</dl>`, next: close + 1 };
  }
};
