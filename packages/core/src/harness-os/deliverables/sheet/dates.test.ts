import { describe, expect, it } from "vitest";

import { readDate } from "./dates.js";
import { formatCellDisplay } from "./format.js";
import { evaluateSheet } from "./formula.js";
import { SHEET_SPEC_VERSION, type CellValue, type SheetTab } from "./types.js";
import { sheetToXlsx } from "./xlsx.js";

function dateTab(...cells: CellValue[]): SheetTab {
  return {
    name: "t",
    columns: [{ header: "Due", type: "date" }],
    rows: cells.map((cell) => [cell]),
  };
}

describe("dates in a date column", () => {
  it.each([
    ["2025-04-03", 45750, "yyyy-mm-dd"],
    ["2025/4/3", 45750, 'yyyy"/"m"/"d'],
    ["2025-04-03 14:30", 45750.604166666664, "yyyy-mm-dd hh:mm"],
    ["3 April 2025", 45750, "[$-409]d mmmm yyyy"],
    ["3-Apr-2025", 45750, "[$-409]d-mmm-yyyy"],
    ["April 3, 2025", 45750, "[$-409]mmmm d, yyyy"],
    ["31.12.2025", 46022, "dd.mm.yyyy"],
    ["12/31/2025", 46022, 'mm"/"dd"/"yyyy'],
    ["2025年4月3日", 45750, 'yyyy"年"m"月"d"日"'],
  ])("%s is a day", (text, serial, format) => {
    expect(readDate(text)).toEqual({ serial, format });
  });

  it.each([
    "03/04/2025",
    "3.4.2025",
    "2025-02-30",
    "29/02/2025",
    "April 2025",
    "Q1 2025",
    "3/4/25",
    "1850-01-01",
    "2025-04-03 25:00",
    "3 Foo 2025",
  ])("%s stays text", (text) => {
    expect(readDate(text)).toBeUndefined();
  });

  it("is a real date in the workbook and as written in the preview", () => {
    const tab = dateTab("3 April 2025", "03/04/2025", "soon");
    const { columns, rows } = evaluateSheet(tab);
    expect(rows.map((row) => formatCellDisplay(row[0]!, columns[0]!))).toEqual([
      "3 April 2025",
      "03/04/2025",
      "soon",
    ]);
    const xml = Buffer.from(
      sheetToXlsx({ version: SHEET_SPEC_VERSION, title: "t", sheets: [tab] }),
    ).toString("utf8");
    expect(xml).toMatch(/<c r="A2" s="\d+"><v>45750<\/v><\/c>/);
    expect(xml).toContain('formatCode="[$-409]d mmmm yyyy"');
    expect(xml).toContain(">03/04/2025</t>");
  });

  it("counts with days, and shows a computed day as a date", () => {
    const { rows } = evaluateSheet(dateTab("2025-04-03", "=A2+30", "=A3-A2"));
    expect(rows.map((row) => row[0]!.value)).toEqual(["2025-04-03", "2025-05-03", 30]);
  });

  it("does not show a number after the last day of the calendar as a date", () => {
    const { rows } = evaluateSheet(dateTab("2025-04-03", "=A2+2912715", "=A2+2912716"));
    expect(rows.map((row) => row[0]!.value)).toEqual(["2025-04-03", "9999-12-31", 2_958_466]);
    expect(rows[2]![0]!.date).toBeUndefined();
  });

  it("leaves a date in a text column alone", () => {
    const { rows } = evaluateSheet({
      name: "t",
      columns: [{ header: "x", type: "text" }],
      rows: [["2025-04-03"]],
    });
    expect(rows[0]![0]!.date).toBeUndefined();
  });
});
