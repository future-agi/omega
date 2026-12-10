/**
 * @module blocks/blockquote
 *
 * Blockquotes: consecutive `>` lines, rendered as nested blocks with the same options
 * and state, so headings inside a quote are anchors too.
 */

export const block = {
  name: "blockquote",
  order: 60,
  read({ lines, index, line, renderBlocks }) {
    if (!/^\s*>\s?/.test(line)) return null;
    const body = [];
    let at = index;
    while (at < lines.length && /^\s*>\s?/.test(lines[at])) {
      body.push(lines[at].replace(/^\s*>\s?/, ""));
      at += 1;
    }
    return { html: `<blockquote>${renderBlocks(body)}</blockquote>`, next: at };
  }
};
