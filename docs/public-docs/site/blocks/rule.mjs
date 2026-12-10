/**
 * @module blocks/rule
 *
 * Horizontal rules (`---`, `***`, `___`). A table's separator row never reaches here:
 * the table block, tried first on the header row above it, consumes both.
 */

export const block = {
  name: "rule",
  order: 40,
  read({ index, line }) {
    if (!/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return null;
    return { html: "<hr>", next: index + 1 };
  }
};
