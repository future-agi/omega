/**
 * @module blocks/table
 *
 * GFM pipe tables: a header row followed by a separator row, then body rows until a
 * line without a `|` or a blank line. Rendered inside a scroll container, so a wide
 * table scrolls on its own instead of pushing the page sideways. The container is a
 * labelled, focusable region (`tabindex="0" role="region" aria-label`), so a keyboard
 * user can scroll it too (UX-21; axe `scrollable-region-focusable`).
 *
 * `readTable` and `tableHtml` are exported for the directives that decorate a table
 * (`<!-- fields -->`, `<!-- table: filter -->`, `<!-- table: matrix -->`), so every
 * table on the site is read one way.
 */

import { escapeHtml } from "../lib/html.mjs";

/** A separator row: `| --- | :--: |`, with or without the outer pipes. */
export function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes("-");
}

/** Cells of a row; `\|` is a literal pipe inside a cell. */
export function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

/** The table starting at `index`: `{ header, rows, next }`, or null when no table starts there. */
export function readTable(lines, index) {
  const line = lines[index];
  if (!line.includes("|") || index + 1 >= lines.length || !isTableSeparator(lines[index + 1])) return null;
  const header = splitRow(line);
  let at = index + 2;
  const rows = [];
  while (at < lines.length && lines[at].includes("|") && lines[at].trim() !== "") {
    rows.push(splitRow(lines[at]));
    at += 1;
  }
  return { header, rows, next: at };
}

/**
 * A table's HTML. `cell(text, column, row)` renders one body cell's contents and `head`
 * one header cell's (both default to inline Markdown); `columnClass(column)` classes a
 * column's cells; `tableClass` classes the <table> and `wrapperClass` the scroll
 * container around it; `labelCells` puts each body cell's column header in its `data-label`, for
 * a table that stacks on a narrow screen. With no options this is exactly the plain table's HTML.
 */
export function tableHtml({ header, rows }, inline, options = {}) {
  const { cell = inline, head = inline, columnClass = () => "", tableClass = "", wrapperClass = "table-scroll", labelCells = false } = options;
  const attribute = (column) => {
    const name = columnClass(column);
    return name ? ` class="${name}"` : "";
  };
  const headHtml = header.map((text, column) => `<th${attribute(column)}>${head(text, column)}</th>`).join("");
  const label = (column) => (labelCells && header[column] ? ` data-label="${escapeHtml(plainHeader(header[column]))}"` : "");
  const body = rows
    .map((row, rowIndex) => `<tr>${row.map((text, column) => `<td${attribute(column)}${label(column)}>${cell(text, column, rowIndex)}</td>`).join("")}</tr>`)
    .join("");
  const table = tableClass ? `<table class="${tableClass}">` : "<table>";
  return `<div class="${wrapperClass}"${regionAttributes(header)}>${table}<thead><tr>${headHtml}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export const block = {
  name: "table",
  order: 50,
  read({ lines, index, inline }) {
    const table = readTable(lines, index);
    if (!table) return null;
    return { html: tableHtml(table, (text) => inline(text)), next: table.next };
  }
};

/** Header text as plain words: link text kept, Markdown marks dropped. */
function plainHeader(text) {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_]/g, "")
    .trim();
}

/** The scroll container's attributes: focusable, and named by the table's column headers. */
function regionAttributes(header) {
  const columns = header.map(plainHeader).filter(Boolean).join(", ");
  return ` tabindex="0" role="region" aria-label="${escapeHtml(columns ? `Table: ${columns}` : "Table")}"`;
}
