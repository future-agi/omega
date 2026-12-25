import { describe, expect, it } from "vitest";

import { sheetToCsv } from "./csv.js";
import { MAX_COLUMNS, MAX_ROWS, MAX_SHEETS, normalizeSheetSpec } from "./normalize.js";
import { renderSheetHtml } from "./render.js";
import type { SheetSpec } from "./types.js";
import { sheetToXlsx } from "./xlsx.js";

const tab = (name: string, columns: number, rows: number, cells = columns) => ({
  name,
  columns: Array.from({ length: columns }, (_, c) => ({ header: `c${c + 1}`, type: "number" })),
  rows: Array.from({ length: rows }, (_, r) => Array.from({ length: cells }, () => r + 1)),
});

describe("a table above the size limits", () => {
  it("keeps ten thousand rows, two hundred columns and fifty tabs whole", () => {
    expect([MAX_ROWS, MAX_COLUMNS, MAX_SHEETS]).toEqual([10_000, 200, 50]);
    const made = normalizeSheetSpec({
      title: "t",
      sheets: [tab("Rows", 1, MAX_ROWS), tab("Columns", MAX_COLUMNS, 1)],
    });
    expect(made.leftOut).toBeUndefined();
    expect(made.sheets.map((sheet) => [sheet.rows.length, sheet.columns.length])).toEqual([
      [MAX_ROWS, 1],
      [1, MAX_COLUMNS],
    ]);
  });

  it("says what was left out in the result, the page and both files", () => {
    const made = normalizeSheetSpec({
      title: "t",
      sheets: [
        tab("Rows", 1, MAX_ROWS + 5),
        tab("Columns", MAX_COLUMNS + 2, 1),
        { ...tab("Wide", 2, 1, 4), rows: [[1, 1, 1], { a: 1, b: 1, c: 1 }, { a: 1, b: 1 }] },
      ],
    });
    expect(made.leftOut).toEqual([
      'the last 5 of 10005 rows of the sheet "Rows", which no sum counts (the limit is 10000 rows in a sheet and 500000 cells in all)',
      '2 of 202 columns of the sheet "Columns" (the limit is 200)',
      '2 cells beyond the last column of the sheet "Wide"',
    ]);
    const note = `Left out: ${made.leftOut!.join("; ")}.`;
    expect(renderSheetHtml(made)).toContain(note.replaceAll('"', "&quot;"));
    const xml = Buffer.from(sheetToXlsx(made)).toString("utf8");
    expect(xml).toContain('<sheet name="Notes"');
    expect(xml).toContain(`>${note}</t>`);
    expect(sheetToCsv(made)).toContain(`\r\n\r\n# Notes\r\n"${note.replaceAll('"', '""')}"`);
    expect(sheetToCsv(made, { sheetIndex: 0 })).not.toContain("Notes"); // one table for a program to read
  });

  it("reads a spec that nobody checked: a text as the list, a value that is no cell value", () => {
    const spec = {
      version: "omega-sheet-spec/v1",
      title: "t",
      leftOut: "=1+1",
      sheets: [{ ...tab("Rows", 1, 1), rows: [[{ a: 1 }], [["b", "c"]]] }],
    } as unknown as SheetSpec;
    expect(sheetToCsv(spec)).toBe(
      'c1\r\n[object Object]\r\n"b,c"\r\n\r\n# Notes\r\nLeft out: =1+1.',
    );
    expect(renderSheetHtml(spec)).toContain("Left out: =1+1.");
    const xml = Buffer.from(sheetToXlsx(spec)).toString("utf8");
    expect(xml).toContain(">Left out: =1+1.</t>"); // a text in the Notes tab, not a formula
    expect(xml).not.toContain("<f>");
  });

  it("names a text that is longer than a cell of the workbook", () => {
    const long = "n".repeat(32_768);
    const made = normalizeSheetSpec({
      title: "t",
      sheets: [
        {
          name: "Texts",
          columns: ["a", "b"],
          rows: [
            ["x", long],
            [long, "n".repeat(32_767)],
          ],
        },
      ],
    });
    const xml = Buffer.from(sheetToXlsx(made)).toString("utf8");
    expect(xml).not.toContain(long);
    expect(xml).toContain(
      ">Texts: the text in B2 is longer than the 32767 characters a cell of this file holds, so its end is missing here. Export the sheet as CSV to keep all of it. The same holds for 1 more in this tab.</t>",
    );
    expect(sheetToCsv(made)).toContain(long);
  });

  it("holds as many rows as fit when the tabs together are too large", () => {
    const made = normalizeSheetSpec({
      title: "t",
      sheets: [tab("A", 50, 9_999), tab("B", 25, 5), tab("C", 25, 5)],
    });
    expect(made.sheets.map((sheet) => sheet.rows.length)).toEqual([9_999, 2, 0]);
    expect(made.leftOut!.map((text) => text.split(", which")[0])).toEqual([
      'the last 3 of 5 rows of the sheet "B"',
      'the last 5 of 5 rows of the sheet "C"',
    ]);
    expect(renderSheetHtml(made)).toContain("<tbody></tbody>");
  }, 30_000);

  it("names the tabs that did not fit", () => {
    const made = normalizeSheetSpec({
      title: "t",
      sheets: Array.from({ length: MAX_SHEETS + 2 }, (_, i) => tab(`Tab ${i + 1}`, 1, 1)),
    });
    expect(made.sheets).toHaveLength(MAX_SHEETS);
    expect(made.leftOut).toEqual(["2 of 52 sheets (the limit is 50): Tab 51, Tab 52"]);
    // A change to the made sheet keeps what was said.
    expect(normalizeSheetSpec(made).leftOut).toEqual(made.leftOut);
  });
});
