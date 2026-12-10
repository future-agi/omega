/**
 * @module blocks/callout
 *
 * Callouts: GitHub's alert syntax, so GitHub draws the same box natively.
 *
 *   > [!WARNING]
 *   > **Limits.**
 *   > - The export is not filtered by the allowlist.
 *
 * The first quoted line is `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or
 * `[!CAUTION]` (any case) with nothing else on it, as GitHub requires. When the next
 * line is a bold run and nothing else (`**Limits.**`), that run is the callout's title,
 * with a trailing `.` or `:` dropped; otherwise the title is the kind ("Warning"). The
 * rest renders as nested blocks. Any other blockquote is left to blocks/blockquote.mjs,
 * so `> [!DANGER]` stays a quote, as it does on GitHub.
 *
 * Output: `<div class="callout callout-<kind>" role="note">` with a title line and an
 * icon. Colours come from the `--callout-<kind>` tokens in the stylesheet.
 */

import { escapeHtml } from "../lib/html.mjs";
import { iconSvg } from "./_icons.mjs";

const QUOTE = /^\s*>\s?/;
const KIND = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i;
const TITLE = /^\s*\*\*([^*]+?)[.:]?\*\*\s*$/;

export const KINDS = ["note", "tip", "important", "warning", "caution"];

export const block = {
  name: "callout",
  order: 55, // before blockquote (60), which would otherwise read the same lines
  read({ lines, index, line, renderBlocks, inline }) {
    if (!QUOTE.test(line)) return null;
    const kind = KIND.exec(line.replace(QUOTE, ""));
    if (!kind) return null;
    const body = [];
    let at = index + 1;
    while (at < lines.length && QUOTE.test(lines[at])) {
      body.push(lines[at].replace(QUOTE, ""));
      at += 1;
    }
    const name = kind[1].toLowerCase();
    const first = body.findIndex((text) => text.trim() !== "");
    const title = first >= 0 ? TITLE.exec(body[first]) : null;
    if (title) body.splice(0, first + 1);
    const heading = title ? inline(title[1].trim()) : escapeHtml(name[0].toUpperCase() + name.slice(1));
    const html =
      `<div class="callout callout-${name}" role="note">` +
      `<p class="callout-title">${iconSvg(name, 16)}<span>${heading}</span></p>` +
      `${renderBlocks(body)}</div>`;
    return { html, next: at };
  }
};
