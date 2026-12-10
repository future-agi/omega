/**
 * @module blocks/paragraph
 *
 * Paragraphs: the fallback block, tried last, so it reads any line nothing else
 * claimed. Consecutive lines join with a space until a blank line, a heading, a
 * fence, a quote, a comment, a list item, a table or a `<details>` line starts
 * (GitHub lets `<details>` interrupt a paragraph too, so a Source block written right
 * under the prose it cites renders the same in both places). Anything the renderer
 * does not recognise is emitted as escaped paragraph text, so a rendering gap shows
 * up as visible text rather than as a missing section.
 */

import { isTableSeparator } from "./table.mjs";

export const block = {
  name: "paragraph",
  order: 1000,
  read({ lines, index, inline }) {
    const paragraph = [];
    let at = index;
    while (at < lines.length && lines[at].trim() !== "" && !/^(#{1,6}\s|```|~~~|\s*>\s?|\s*<!--|\s*<\/?details\b)/i.test(lines[at])) {
      const next = lines[at];
      if (/^(\s*)([-*]|\d+\.)\s+/.test(next) && paragraph.length > 0) break;
      if (next.includes("|") && at + 1 < lines.length && isTableSeparator(lines[at + 1])) break;
      paragraph.push(next.trim());
      at += 1;
    }
    // A line no block reads (a backtick fence whose info string holds a backtick) is skipped.
    if (paragraph.length === 0) return { html: null, next: index + 1 };
    return { html: `<p>${inline(paragraph.join(" "))}</p>`, next: at };
  }
};
