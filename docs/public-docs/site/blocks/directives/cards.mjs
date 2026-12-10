/**
 * @module blocks/directives/cards
 *
 * A grid of link cards (spec 4.1: "Next steps", hubs, the landing page):
 *
 *   <!-- cards cols=3 icons=rocket,wrench,book -->
 *   - [Quickstart](get-started/quickstart.md): Your first agent in six commands.
 *   - [Tools](components/tools.md): Give an agent something to do.
 *   - [Recipes](cookbook/index.md)
 *   <!-- /cards -->
 *
 * On GitHub this is a link list. On the site each item is an `<a class="card">` in a
 * list. Every href goes through `options.linkResolver`, the link gate, exactly as an
 * inline link does, so a card to a missing page fails the build. The description is
 * inline Markdown; a link inside it is still resolved (and so checked), but drawn as
 * text, because a link cannot sit inside the card's own link.
 *
 * `cols=1..4` fixes the column count on wide screens (the default fits as many as the
 * width allows). `icons=` names one icon per card, in order (blocks/_icons.mjs lists
 * them); a card past the end of the list has none.
 *
 * Fails the build: a missing `<!-- /cards -->`, a line that is not a card item, an
 * unknown icon, and `cols` outside 1..4.
 */

import { escapeHtml } from "../../lib/html.mjs";
import { CARD_ICONS, iconSvg } from "../_icons.mjs";
import { checkAttributes, directiveError, findClose } from "../_directive.mjs";

const ITEM = /^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)\s*(?::\s*(.*))?$/;
const COMMENT_LINE = /^\s*<!--.*-->\s*$/;

/** Inline HTML with its links reduced to their text (a card is already a link). */
const unlink = (html) => html.replace(/<a\b[^>]*>(.*?)<\/a>/g, "$1");

export const directive = {
  names: ["cards"],
  read(ctx, parsed) {
    const { lines, index, options, inline } = ctx;
    const { cols, icons } = checkAttributes(ctx, parsed, ["cols", "icons"]);
    if (cols !== undefined && !/^[1-4]$/.test(cols)) throw directiveError(ctx, `<!-- cards cols=${cols} -->: cols is 1, 2, 3 or 4`);
    const iconNames = icons ? icons.split(",").map((name) => name.trim()).filter(Boolean) : [];
    for (const name of iconNames) {
      if (!CARD_ICONS.includes(name)) {
        throw directiveError(ctx, `<!-- cards --> has no icon "${name}" (known: ${CARD_ICONS.join(", ")})`);
      }
    }
    const close = findClose(lines, index, "cards");
    if (close < 0) throw directiveError(ctx, "<!-- cards --> has no <!-- /cards --> below it");

    const cards = [];
    for (const line of lines.slice(index + 1, close)) {
      if (line.trim() === "" || COMMENT_LINE.test(line)) continue;
      const item = ITEM.exec(line);
      if (item) {
        cards.push({ title: item[1], href: item[2], description: item[3] ?? "" });
      } else if (/^\s{2,}\S/.test(line) && cards.length > 0) {
        cards[cards.length - 1].description += ` ${line.trim()}`; // a wrapped description
      } else {
        throw directiveError(ctx, `<!-- cards --> holds ${JSON.stringify(line.trim())}; each card is "- [Title](link): description"`);
      }
    }

    const resolve = typeof options.linkResolver === "function" ? options.linkResolver : (href) => href;
    const items = cards
      .map((card, position) => {
        const href = resolve(card.href, { image: false });
        const external = /^https?:\/\//.test(href) ? ' target="_blank" rel="noopener noreferrer"' : "";
        const icon = iconNames[position] ? `<span class="card-icon">${iconSvg(iconNames[position])}</span>` : "";
        const description = card.description.trim() ? `<span class="card-desc">${unlink(inline(card.description.trim()))}</span>` : "";
        const title = `<span class="card-title">${unlink(inline(card.title))}</span>`;
        return href === null
          ? `<li><span class="card">${icon}${title}${description}</span></li>`
          : `<li><a class="card" href="${escapeHtml(href)}"${external}>${icon}${title}${description}</a></li>`;
      })
      .join("");
    return { html: `<ul class="cards${cols ? ` cols-${cols}` : ""}">${items}</ul>`, next: close + 1 };
  }
};
