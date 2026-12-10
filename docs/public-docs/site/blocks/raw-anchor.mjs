/**
 * @module blocks/raw-anchor
 *
 * A standalone, attribute-free raw anchor gives prose a stable link target without
 * creating a heading. Paragraphs, fences and tables consume their own lines first.
 *
 * The rule is local to the anchor line and the line after it; it never infers list
 * structure from earlier lines. An unindented anchor stands alone. An anchor indented
 * one to three spaces counts only directly above a `<details>` block at the same
 * indentation (a Source block inside a list item). Four or more spaces, or a tab, is
 * never an anchor, so a link to one fails the link gate rather than resolving.
 */

import { escapeHtml } from "../lib/html.mjs";
import { isTableSeparator } from "./table.mjs";

const ANCHOR = /^( {0,3})<a id="([A-Za-z][A-Za-z0-9_-]*)"><\/a>$/;
const DETAILS_OPEN = /^<details\b/i;

/** Lines the paragraph reader also treats as the start of a new block. */
function startsBlock(lines, index) {
  const next = lines[index];
  return /^(#{1,6}\s|```|~~~|\s*>\s?|\s*<!--|\s*<\/?details\b|\s*(?:[-*]|\d+\.)\s+)/i.test(next) ||
    (next.includes("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1]));
}

export const block = {
  name: "raw-anchor",
  order: 90,
  read({ lines, index, line, state }) {
    const match = ANCHOR.exec(line);
    if (!match) return null;
    const indent = match[1];
    const next = lines[index + 1];
    if (indent !== "") {
      // Only directly above a <details> line with exactly the same indentation.
      if (next === undefined || !next.startsWith(indent) || !DETAILS_OPEN.test(next.slice(indent.length))) return null;
    } else if (next !== undefined && next.trim() !== "" && !startsBlock(lines, index + 1)) {
      // Do not turn the first line of a multi-line paragraph into raw HTML.
      return null;
    }
    const id = match[2];
    state.anchors.push(id);
    return { html: `<a id="${escapeHtml(id)}"></a>`, next: index + 1 };
  }
};
