import { describe, expect, it } from "vitest";
import { extractDocumentText } from "./document-text.js";
import { documentFileReadResult } from "./file-read-document.js";
import { dateFormatKind, displayNumber } from "./spreadsheet-text.js";
import { sheetToXlsx } from "./harness-os/deliverables/sheet/xlsx.js";
import { zipPackage } from "./office-package.fixture.js";

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

function workbook(options: { readonly date1904?: boolean } = {}): Uint8Array {
  const sheet = (rows: string) => `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`;
  return zipPackage([
    {
      name: "[Content_Types].xml",
      data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
        <Override PartName="/xl/worksheets/terms.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
        <Override PartName="/xl/worksheets/workings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
        <Override PartName="/xl/chartsheets/chart.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/>
        <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
      </Types>`
    },
    { name: "_rels/.rels", data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="r" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    {
      name: "xl/workbook.xml",
      data: `<workbook xmlns="${MAIN}" xmlns:r="${REL}">${options.date1904 === true ? '<workbookPr date1904="1"/>' : ""}<sheets>
        <sheet name="Terms" sheetId="1" r:id="s1"/><sheet name="Workings" sheetId="2" state="hidden" r:id="s2"/><sheet name="Chart" sheetId="3" r:id="s3"/>
      </sheets></workbook>`
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships xmlns="${PKG_REL}">
        <Relationship Id="s1" Type="${REL}/worksheet" Target="worksheets/terms.xml"/>
        <Relationship Id="s2" Type="${REL}/worksheet" Target="worksheets/workings.xml"/>
        <Relationship Id="s3" Type="${REL}/chartsheet" Target="chartsheets/chart.xml"/>
        <Relationship Id="st" Type="${REL}/styles" Target="styles.xml"/>
      </Relationships>`
    },
    {
      name: "xl/styles.xml",
      data: `<styleSheet xmlns="${MAIN}"><numFmts count="1"><numFmt numFmtId="164" formatCode="0.00%"/></numFmts>
        <cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="22"/></cellXfs></styleSheet>`
    },
    {
      name: "xl/worksheets/terms.xml",
      data: sheet([
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Term</t></is></c><c r="B1" t="inlineStr"><is><t>Value</t></is></c></row>',
        '<row r="2"><c r="A2" t="inlineStr"><is><t>Closing date</t></is></c><c r="B2" s="1"><v>45292</v></c></row>',
        '<row r="3"><c r="A3" t="inlineStr"><is><t>Margin</t></is></c><c r="B3" s="2"><v>0.0225</v></c></row>',
        '<row r="5" hidden="1"><c r="A5" t="inlineStr"><is><t>Funded at</t></is></c><c r="C5" s="3"><v>45292.5</v></c></row>'
      ].join(""))
    },
    { name: "xl/worksheets/workings.xml", data: sheet('<row r="1"><c r="A1"><v>7</v></c></row>') },
    { name: "xl/chartsheets/chart.xml", data: `<chartsheet xmlns="${MAIN}"/>` }
  ]);
}

/** A one-worksheet workbook from inline row XML, with an optional shared-strings table, for the volume tests. */
function singleSheet(rowsXml: string, sharedStrings?: readonly string[]): Uint8Array {
  const entries = [
    {
      name: "[Content_Types].xml",
      data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
        <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
      </Types>`
    },
    { name: "_rels/.rels", data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="r" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="S" sheetId="1" r:id="s1"/></sheets></workbook>` },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships xmlns="${PKG_REL}"><Relationship Id="s1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/>${
        sharedStrings === undefined ? "" : `<Relationship Id="ss" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>`
      }</Relationships>`
    },
    { name: "xl/worksheets/sheet1.xml", data: `<worksheet xmlns="${MAIN}"><sheetData>${rowsXml}</sheetData></worksheet>`, deflate: true }
  ];
  if (sharedStrings !== undefined) {
    // Stored, not deflated: a long repeated string would trip the ZIP 200:1 ratio guard before the text budget.
    entries.push({ name: "xl/sharedStrings.xml", data: `<sst xmlns="${MAIN}">${sharedStrings.map((value) => `<si><t>${value}</t></si>`).join("")}</sst>` });
  }
  return zipPackage(entries);
}

describe("XLSX text for file_read", () => {
  it("reads every sheet with row numbers and column letters, dates shown as dates", () => {
    const result = extractDocumentText(workbook(), "pricing.xlsx");
    expect(result.format).toBe("XLSX spreadsheet");
    expect(result.text.split("\n")).toEqual([
      "[sheet 1 of 3: Terms]",
      "row\tA\tB\tC",
      "1\tTerm\tValue",
      "2\tClosing date\t2024-01-01",
      "3\tMargin\t0.0225",
      "5 (hidden)\tFunded at\t\t2024-01-01 12:00:00",
      "",
      "[sheet 2 of 3: Workings, hidden]",
      "row\tA",
      "1\t7",
      "",
      "[sheet 3 of 3: Chart] not shown: its relationship is missing, external, or not a worksheet.",
      ""
    ]);
    expect(result.warnings[0]).toContain("formulas were not recalculated");
  });

  it("uses the workbook's 1904 date system", () => {
    expect(extractDocumentText(workbook({ date1904: true }), "mac.xlsx").text).toContain("2\tClosing date\t2028-01-02");
  });

  it("reads a workbook Omega generated", () => {
    const bytes = sheetToXlsx({
      version: "omega-sheet-spec/v1",
      title: "Facts",
      sheets: [{ name: "Facts", columns: [{ header: "Name", type: "text" }, { header: "Value", type: "number" }], rows: [["alpha", 42], ["beta", 7]] }]
    });
    expect(extractDocumentText(bytes, "facts.xlsx").text).toBe("[sheet 1 of 1: Facts]\nrow\tA\tB\n1\tName\tValue\n2\talpha\t42\n3\tbeta\t7\n");
  });

  it("tells date, time and number formats apart", () => {
    expect(["mm-dd-yy", "d-mmm-yy", "[$-409]mmmm d, yyyy", "mmm-yy"].map(dateFormatKind)).toEqual(["date", "date", "date", "date"]);
    expect(["h:mm AM/PM", "h:mm:ss", "mm:ss"].map(dateFormatKind)).toEqual(["time", "time", "time"]);
    expect(dateFormatKind("m/d/yy h:mm")).toBe("datetime");
    expect(["0.00%", "#,##0.00", "0.00E+00", "General", '0 "days"', "[h]:mm:ss", "@"].map(dateFormatKind))
      .toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
    // Serial 60 is Excel's phantom 1900-02-29; 59 and 61 are the days around it.
    expect(["59", "60", "61"].map((raw) => displayNumber(raw, { id: 14, code: "mm-dd-yy" }, "1900")))
      .toEqual(["1900-02-28", "1900-02-29", "1900-03-01"]);
    expect(displayNumber("0", { id: 14, code: "mm-dd-yy" }, "1900")).toBe("0");
    expect(displayNumber("1234.5", { id: 164, code: "0.00%" }, "1900")).toBe("1234.5");
    // Floating-point noise a spreadsheet never shows: at most 15 significant digits.
    expect(["83.90000000000001", "-70.40000000000001", "0.30000000000000004", "0.0225"].map((raw) => displayNumber(raw, undefined, "1900")))
      .toEqual(["83.9", "-70.4", "0.3", "0.0225"]);
    expect(displayNumber("12345678901234567890", undefined, "1900")).toBe("12345678901234567890");
  });

  it("reads a sheet with more rows than V8's spread arity cap, instead of crashing", () => {
    // 130,000 single-value rows: above V8's ~125,000 spread limit, so Math.max(1, ...widths) threw
    // "Maximum call stack size exceeded"; the aggregating loop reads the whole sheet as a normal window.
    const parts: string[] = [];
    for (let r = 1; r <= 130_000; r += 1) parts.push(`<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="B${r}"><v>${r * 2}</v></c></row>`);
    const bytes = singleSheet(parts.join(""));
    const result = extractDocumentText(bytes, "rows.xlsx");
    expect(result.format).toBe("XLSX spreadsheet");
    expect(result.text).toContain("\n130000\t130000\t260000\n");
    const window = documentFileReadResult("rows.xlsx", bytes, { maxChars: 2_000, lineNumbers: false });
    expect(window.totalLines).toBe(130_002); // [sheet …] + row header + 130,000 rows
    expect(window.format).toBe("XLSX spreadsheet");
  }, 120_000);

  it("refuses an amplified workbook with a bounded error, not an out-of-memory crash", () => {
    // 600 rows, each one cell citing the same 32,000-character shared string: 19.2M characters from a ~30 KB file.
    // Without an aggregate budget the whole-workbook reader buffers it all and the 16M guard fires only after the
    // text is assembled (hundreds of MB); the budget trips as cells are read and returns the bounded refusal.
    const parts: string[] = [];
    for (let r = 1; r <= 600; r += 1) parts.push(`<row r="${r}"><c r="A${r}" t="s"><v>0</v></c></row>`);
    const bytes = singleSheet(parts.join(""), ["x".repeat(32_000)]);
    expect(() => extractDocumentText(bytes, "amp.xlsx")).toThrow(/workbook text exceeds the 16000000-character limit/u);
    const refusal = documentFileReadResult("amp.xlsx", bytes, { maxChars: 2_000, lineNumbers: false });
    expect(refusal.ok).toBe(false);
    expect(refusal.binary).toBe(true);
    expect(refusal.format).toBe("XLSX spreadsheet");
    expect(String(refusal.error)).toContain("workbook text exceeds the 16000000-character limit for a whole-workbook read");
  }, 120_000);
});
