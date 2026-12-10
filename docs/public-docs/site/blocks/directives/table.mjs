/**
 * @module blocks/directives/table
 *
 * Table decorations (spec 4.1), on the table directly below the directive:
 *
 *   <!-- table: filter -->          a filter box above the table (the env reference,
 *                                   the how-to hub, the CLI index, the cookbook)
 *   <!-- table: matrix -->          yes / no / partial cells become marks with text
 *   <!-- table: matrix filter -->   both
 *   <!-- table: stack -->           on a screen up to 600px wide each row stacks into a block: the
 *                                   first cell is its title and every other cell carries its column
 *                                   header as a label (for wide reference tables with long cells)
 *
 * On GitHub it is a plain table. Matrix cells are matched at the start of the cell,
 * case-insensitively; the words after the mark stay as a note ("Yes, via a proxy").
 * The first column is the row's label and is never marked. Each mark keeps its word as
 * visually hidden text, so a screen reader (and a page without the stylesheet) reads
 * "Yes", not an icon.
 *
 * The filter box and its row count start `hidden`: without the client script they
 * could do nothing, so the table reads as a plain table. The script shows them.
 *
 * Fails the build: no kind, an unknown kind, or no table directly below.
 */

import { iconSvg } from "../_icons.mjs";
import { directiveError } from "../_directive.mjs";
import { readTable, tableHtml } from "../table.mjs";

const KINDS = ["filter", "matrix", "stack"];
const MARK = /^(yes|no|partial)\b[\s,.;:—–-]*(.*)$/i;

/** A matrix cell: a leading yes / no / partial becomes a mark; the rest stays a note. */
export function matrixCell(text, inline) {
  const match = MARK.exec(text.trim());
  if (!match) return inline(text);
  const kind = match[1].toLowerCase();
  const word = kind[0].toUpperCase() + kind.slice(1);
  const note = match[2].trim() ? ` <span class="mx-note">${inline(match[2].trim())}</span>` : "";
  return `<span class="mx mx-${kind}" title="${word}">${iconSvg(kind, 16)}<span class="sr-only">${word}</span></span>${note}`;
}

export const directive = {
  names: ["table"],
  read(ctx, parsed) {
    const { lines, index, inline } = ctx;
    const kinds = parsed.colon ? parsed.text.split(/[\s,]+/).filter(Boolean) : [];
    if (kinds.length === 0) throw directiveError(ctx, `<!-- table --> needs a kind: <!-- table: ${KINDS.join(" -->, <!-- table: ")} -->`);
    for (const kind of kinds) {
      if (!KINDS.includes(kind)) throw directiveError(ctx, `<!-- table: ${parsed.text} -->: no table kind "${kind}" (known: ${KINDS.join(", ")})`);
    }

    let at = index + 1;
    while (at < lines.length && lines[at].trim() === "") at += 1;
    const table = at < lines.length ? readTable(lines, at) : null;
    if (!table) throw directiveError(ctx, `<!-- table: ${parsed.text} --> needs a table directly below it`);

    const matrix = kinds.includes("matrix");
    let html = tableHtml(table, inline, {
      cell: (text, column) => (matrix && column > 0 ? matrixCell(text, inline) : inline(text)),
      tableClass: matrix ? "matrix" : "",
      wrapperClass: kinds.includes("stack") ? "table-scroll stack" : "table-scroll",
      labelCells: kinds.includes("stack")
    });
    if (kinds.includes("filter")) {
      html =
        `<div class="table-filter">` +
        `<input type="search" class="filter-input" placeholder="Filter rows" aria-label="Filter the rows of the table below" hidden>` +
        `${html}<p class="filter-count" aria-live="polite" hidden></p></div>`;
    }
    return { html, next: table.next };
  }
};
