/**
 * @module blocks/directives/page
 *
 * Page metadata (spec 3.1 and 4.1), on line 2, right under the H1:
 *
 *   # Connect to Postgres
 *   <!-- page: type=integration status=ready evidence=daemon requires=hosted package=@omega/memory -->
 *
 * Invisible on GitHub. On the site it draws the badge row under the title, from the
 * keys this block knows:
 *
 *   evidence=ci|ci-replay|daemon|fake-live|unit|none   the evidence badge (blocks/_badges.mjs)
 *   requires=hosted                                    the "Needs a hosted server" pill
 *   status=ready|stub|retired                          a stub gets a "Draft" badge; a retired page a banner
 *   applies-to, replaced-by, vendor, review-by         A4 keys: blocks/_page-extras.mjs draws and checks them
 *   package=<name>, import=<path>                      code chips (integration pages)
 *
 * Every other key (`type`, `backed-by`, `toc`, `layout`, and any later one) is carried
 * as a `data-*` attribute on the row, and otherwise left to whoever reads it: the shell
 * (`layout`, `toc`) and the `page-meta` gate (`type`, `backed-by`). They read the source
 * with `parsePageMeta`, exported below, so every reader parses the line one way. A page
 * whose metadata draws no badge gets no row.
 *
 * Fails the build: an unknown `evidence`, `requires` or `status` value (a typo there
 * would otherwise hide the page's honest status), and metadata that is not key=value.
 */

import { escapeHtml } from "../../lib/html.mjs";
import { choices, codeChip, eePill, EVIDENCE, evidenceBadge, REQUIRES } from "../_badges.mjs";
import { directiveError, parseDirective } from "../_directive.mjs";
import { pageMetaExtras, STATUSES } from "../_page-extras.mjs";

/**
 * The page metadata of a Markdown source: the key=value pairs of its first
 * `<!-- page: … -->` line above the first `##` heading, or null when it has none.
 */
export function parsePageMeta(markdown) {
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (/^##\s/.test(line)) return null;
    const directive = parseDirective(line);
    if (directive && directive.name === "page" && !directive.closing) return directive.attributes;
  }
  return null;
}

export const directive = {
  names: ["page"],
  read(ctx, parsed) {
    const meta = parsed.colon ? parsed.attributes : null;
    if (!meta) throw directiveError(ctx, `page metadata is key=value pairs: <!-- page: type=how-to status=ready -->, not ${JSON.stringify(ctx.line.trim())}`);
    const { evidence, requires, status } = meta;
    if (evidence !== undefined && !Object.hasOwn(EVIDENCE, evidence)) {
      throw directiveError(ctx, `page metadata: evidence=${evidence} is not one of ${choices(EVIDENCE)}`);
    }
    if (requires !== undefined && !Object.hasOwn(REQUIRES, requires)) {
      throw directiveError(ctx, `page metadata: requires=${requires} is not one of ${choices(REQUIRES)}`);
    }
    if (status !== undefined && !STATUSES.includes(status)) {
      throw directiveError(ctx, `page metadata: status=${status} is not one of ${STATUSES.join(", ")}`);
    }

    let extras;
    try {
      extras = pageMetaExtras(meta, ctx.inline);
    } catch (error) {
      throw directiveError(ctx, error.message);
    }

    const badges = [];
    if (status === "stub") badges.push('<span class="badge badge-stub" title="This page is still being written.">Draft</span>');
    if (evidence !== undefined) badges.push(evidenceBadge(evidence));
    if (requires !== undefined) badges.push(eePill());
    if (meta.package) badges.push(codeChip("Package", meta.package));
    if (meta.import) badges.push(codeChip("Import", meta.import));
    badges.push(...extras.badges);
    if (badges.length === 0) return { html: extras.before || null, next: ctx.index + 1 };

    const data = Object.entries(meta)
      .filter(([key]) => /^[a-z][a-z0-9-]*$/.test(key))
      .map(([key, value]) => ` data-${key}="${escapeHtml(value)}"`)
      .join("");
    return { html: `${extras.before}<div class="page-badges"${data}>${badges.join("")}</div>`, next: ctx.index + 1 };
  }
};
