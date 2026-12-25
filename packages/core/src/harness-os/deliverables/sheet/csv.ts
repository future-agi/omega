/**
 * @module harness-os/deliverables/sheet/csv
 *
 * CSV export — a pure function of the {@link SheetSpec}. Formulas are evaluated (via the shared engine) so the
 * CSV carries COMPUTED values, not `"=…"` strings: the export is the real numbers, RFC-4180-quoted. A
 * multi-sheet workbook is written as its sheets in order, each preceded by a `name` marker row and separated by
 * a blank line (a single CSV file is one table by nature; this keeps every sheet's data recoverable). What the workbook
 * does not hold or does not count stands in the same way at the end, as in the "Notes" tab of the XLSX file.
 */

import { cellExportValue } from "./format.js";
import { evaluateTabs, workbookNotes, type EvaluatedSheet } from "./formula.js";
import type { SheetSpec, SheetTab } from "./types.js";

/** Options for {@link sheetToCsv}. */
export interface SheetCsvOptions {
  /** Export only this sheet (0-based). Omit to export every sheet in order. */
  readonly sheetIndex?: number;
}

/** Render a workbook (or one sheet) to CSV text with computed values. */
export function sheetToCsv(spec: SheetSpec, options: SheetCsvOptions = {}): string {
  const selected =
    options.sheetIndex !== undefined ? [spec.sheets[options.sheetIndex]].filter(isTab) : spec.sheets;
  const evaluated = evaluateTabs(spec, selected);
  const blocks = selected.map((sheet, i) => sheetCsvBlock(sheet, evaluated[i]!, selected.length > 1));
  const notes = options.sheetIndex === undefined ? workbookNotes(spec, evaluated) : [];
  if (notes.length > 0) blocks.push(["# Notes", ...notes.map((text) => csvCell(text))].join("\r\n"));
  return blocks.join("\r\n\r\n");
}

/** One sheet's CSV block; when the workbook has multiple sheets, a leading single-cell name marker row. */
function sheetCsvBlock(sheet: SheetTab, evaluated: EvaluatedSheet, labelled: boolean): string {
  const lines: string[] = [];
  if (labelled) lines.push(csvCell(`# ${sheet.name}`));
  lines.push(sheet.columns.map((col) => csvCell(col.header)).join(","));
  for (const row of evaluated.rows) {
    lines.push(
      row
        .map((cell) => csvCell(cellExportValue(cell), cell.numeric))
        .join(",")
    );
  }
  return lines.join("\r\n");
}

/** OWASP CSV formula-injection triggers: leading =, +, -, @, tab, CR (or leading whitespace before =, +, -, @). */
const CSV_FORMULA_TRIGGER = /^[\t\r]|^\s*[=+\-@＝＋－＠]/;
const PURE_NUMERIC_LITERAL = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** RFC-4180 quoting with OWASP CSV formula neutralization for untrusted/non-numeric strings. */
function csvCell(value: string, numericLiteral = false): string {
  const safe =
    !(numericLiteral && PURE_NUMERIC_LITERAL.test(value)) && CSV_FORMULA_TRIGGER.test(value)
      ? `'${value}`
      : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function isTab(value: SheetTab | undefined): value is SheetTab {
  return value !== undefined;
}
