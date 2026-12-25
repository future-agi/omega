import { describe, expect, it } from "vitest";

import { evaluateSheet, coerceNumber, columnLetter, parseA1 } from "./formula.js";
import { normalizeSheetSpec } from "./normalize.js";
import { repairSheetFormulas } from "./repair.js";
import { renderSheetHtml } from "./render.js";
import { sheetToCsv } from "./csv.js";
import { sheetToXlsx } from "./xlsx.js";
import { exportSheet } from "./export.js";
import { generateSheetSpec } from "./spec.js";
import { sheetGenerator } from "./generator.js";
import { SheetError } from "./errors.js";
import { SHEET_SPEC_VERSION, type GeminiPort, type SheetSpec, type SheetTab } from "./types.js";

/** A tab exercising literals, an inline formula, a range roll-up, and a derived column. */
const MODEL_TAB: SheetTab = {
  name: "Model",
  columns: [
    { header: "Month", type: "text" },
    { header: "New MRR", type: "currency", unit: "$" },
    { header: "Churn", type: "currency", unit: "$" },
    { header: "Ending MRR", type: "currency", unit: "$" }
  ],
  rows: [
    ["Jan", 8000, 500, "=B2-C2"],
    ["Feb", 9000, 600, "=D2+B3-C3"],
    ["Total", "=SUM(B2:B3)", "=SUM(C2:C3)", "=D3"]
  ]
};

function spec(sheets: SheetTab[], title = "Test Workbook"): SheetSpec {
  return { version: SHEET_SPEC_VERSION, title, sheets };
}

describe("sheet formula engine", () => {
  it("computes inline formulas, cumulative derivations, and range roll-ups", () => {
    const evaluated = evaluateSheet(MODEL_TAB);
    // Ending MRR Jan = 8000 - 500
    expect(evaluated.rows[0]![3]!.value).toBe(7500);
    // Ending MRR Feb = 7500 + 9000 - 600
    expect(evaluated.rows[1]![3]!.value).toBe(15900);
    // Total New MRR = SUM(B2:B3) = 8000 + 9000
    expect(evaluated.rows[2]![1]!.value).toBe(17000);
    // Total Ending MRR = D3 (points at Feb ending)
    expect(evaluated.rows[2]![3]!.value).toBe(15900);
    expect(evaluated.rows[2]![1]!.formula).toBe("SUM(B2:B3)");
  });

  it("supports arithmetic, functions, percent, and power", () => {
    const tab: SheetTab = {
      name: "M",
      columns: [{ header: "x", type: "number" }],
      rows: [[10], [20], ["=SUM(A2:A3)"], ["=AVERAGE(A2:A3)"], ["=A2*5%"], ["=2^3"], ["=ROUND(A5/3,2)"]]
    };
    const r = evaluateSheet(tab).rows;
    expect(r[2]![0]!.value).toBe(30); // SUM
    expect(r[3]![0]!.value).toBe(15); // AVERAGE
    expect(r[4]![0]!.value).toBeCloseTo(0.5); // 10 * 5%
    expect(r[5]![0]!.value).toBe(8); // 2^3
    expect(r[6]![0]!.value).toBe(5); // ROUND(A5/3,2) where A5=AVERAGE(A2:A3)=15 ⇒ 15/3=5
  });

  it("surfaces div-by-zero and cycles as error tokens, not throws", () => {
    const divTab: SheetTab = { name: "D", columns: [{ header: "x", type: "number" }], rows: [[0], ["=1/A2"]] };
    expect(evaluateSheet(divTab).rows[1]![0]!.error).toBe("#DIV/0!");

    const cycleTab: SheetTab = { name: "C", columns: [{ header: "x", type: "number" }], rows: [["=A3"], ["=A2"]] };
    const cyc = evaluateSheet(cycleTab).rows;
    expect(cyc[0]![0]!.error).toBe("#CYCLE!");
  });

  it("applies A1 formula overrides and reads blank refs as 0", () => {
    const tab: SheetTab = {
      name: "O",
      columns: [{ header: "x", type: "number" }, { header: "y", type: "number" }],
      rows: [[5, null], [7, null]],
      formulas: { B2: "=A2+A3", B3: "=A3+Z9" } // Z9 is blank ⇒ 0
    };
    const r = evaluateSheet(tab).rows;
    expect(r[0]![1]!.value).toBe(12);
    expect(r[1]![1]!.value).toBe(7);
  });

  it("coerces loose numeric strings and A1 helpers round-trip", () => {
    expect(coerceNumber("$1,200")).toBe(1200);
    expect(coerceNumber("8%")).toBeCloseTo(0.08);
    expect(coerceNumber("(300)")).toBe(-300);
    expect(columnLetter(0)).toBe("A");
    expect(columnLetter(26)).toBe("AA");
    expect(parseA1("B2")).toEqual({ col: 1, row: 0 });
    expect(parseA1("A1")).toBeUndefined(); // header row is not a data cell
  });
});

describe("sheet normalize", () => {
  it("pads ragged rows, coerces column types, and drops empty sheets", () => {
    const normalized = normalizeSheetSpec({
      title: "N",
      sheets: [
        { name: "Good", columns: [{ header: "a", type: "money" }, { header: "b", type: "number" }], rows: [[1], [2, 3, 4]] },
        { name: "Empty", columns: [], rows: [] }
      ]
    });
    expect(normalized.version).toBe(SHEET_SPEC_VERSION);
    expect(normalized.sheets).toHaveLength(1);
    expect(normalized.sheets[0]!.columns[0]!.type).toBe("text"); // "money" is not a valid type ⇒ text
    expect(normalized.sheets[0]!.rows[0]).toEqual([1, null]); // padded to width 2
    expect(normalized.sheets[0]!.rows[1]).toEqual([2, 3]); // truncated to width 2
  });
});

describe("sheet render", () => {
  it("emits a self-contained HTML table with computed values, escaped, formula-tagged", () => {
    const html = renderSheetHtml(spec([MODEL_TAB]), { theme: "light" });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<table>");
    expect(html).toContain("$7,500"); // computed + currency-formatted Jan ending MRR
    expect(html).toMatch(/class="[^"]*formula[^"]*"/); // formula cells tagged
    expect(html).toContain("SUM(B2:B3)"); // formula visible in the cell tooltip
    expect(html).not.toContain("<script src"); // no external script
  });

  it("escapes untrusted cell + title content", () => {
    const evil = spec([{ name: "X", columns: [{ header: "<b>", type: "text" }], rows: [["<script>alert(1)</script>"]] }], "<img>");
    const html = renderSheetHtml(evil);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("sheet exports", () => {
  it("CSV carries computed values, RFC-4180 quoted", () => {
    const csv = sheetToCsv(spec([MODEL_TAB]));
    expect(csv).toContain("Month,New MRR,Churn,Ending MRR");
    expect(csv).toContain("Jan,8000,500,7500"); // formula computed to 7500
    expect(csv).toContain("Total,17000,1100,15900");
  });

  it("P2-3: CSV neutralizes OWASP formula-trigger prefixes (=, +, -, @, tab, CR) in strings and headers while preserving negative numbers", () => {
    const formulaTab: SheetTab = {
      name: "Sec",
      columns: [
        { header: "=HEADER_CMD()", type: "text" },
        { header: "Payload", type: "text" },
        { header: "Delta", type: "number" }
      ],
      rows: [
        ["+1+1", "-cmd|' /C calc'!A0", -500],
        ["@SUM(A1:A2)", "\t=HYPERLINK(\"http://evil\")", 42],
        ["\r=1+1", "  =2+2", -12.5]
      ]
    };
    const csv = sheetToCsv(spec([formulaTab]));
    const rows = csv.split("\r\n");
    expect(rows[0]).toBe("'=HEADER_CMD(),Payload,Delta");
    expect(rows[1]).toBe("'+1+1,'-cmd|' /C calc'!A0,-500");
    expect(rows[2]).toContain("'@SUM(A1:A2),\"'\t=HYPERLINK(\"\"http://evil\"\")\",42");
    expect(csv).toContain("\"'\\r=1+1\"".replace("\\r", "\r"));
    expect(csv).toContain("'  =2+2,-12.5");
  });

  it("XLSX is a valid store-method zip carrying a worksheet with a live <f> formula", () => {
    const bytes = sheetToXlsx(spec([MODEL_TAB]));
    const buf = Buffer.from(bytes);
    // Local file header signature "PK\x03\x04" and end-of-central-directory "PK\x05\x06".
    expect(buf.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    expect(buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true);
    // Store method (no compression) ⇒ the part XML is verbatim in the archive bytes.
    const text = buf.toString("latin1");
    expect(text).toContain("[Content_Types].xml");
    expect(text).toContain("xl/worksheets/sheet1.xml");
    expect(text).toContain("<f>SUM(B2:B3)</f>");
    expect(text).toContain("<v>7500</v>");
  });

  it("export dispatch handles json + rejects unknown formats", async () => {
    const json = await exportSheet(spec([MODEL_TAB]), "json");
    expect(json.filename).toBe("test-workbook.json");
    expect(json.mime).toContain("application/json");
    await expect(exportSheet(spec([MODEL_TAB]), "pdf")).rejects.toBeInstanceOf(SheetError);
  });
});

describe("sheet generator (DeliverableGenerator)", () => {
  const WORKBOOK_JSON = JSON.stringify({
    title: "SaaS Model",
    sheets: [
      {
        name: "Model",
        columns: [
          { header: "Month", type: "text" },
          { header: "MRR", type: "currency" }
        ],
        rows: [
          ["Jan", 8000],
          ["Feb", 9000],
          ["Total", "=SUM(B2:B3)"]
        ]
      }
    ]
  });

  function stubGemini(payload: string): GeminiPort {
    return {
      id: "stub:gemini",
      supports: ["text"],
      async generate() {
        return { content: payload };
      }
    };
  }

  it("generate → titled spec; render + export are pure over it", async () => {
    const { title, spec: generated } = await sheetGenerator.generate(
      { prompt: "a SaaS model" },
      { gemini: stubGemini("```json\n" + WORKBOOK_JSON + "\n```") }
    );
    expect(title).toBe("SaaS Model");
    expect(generated.sheets[0]!.rows).toHaveLength(3);
    const html = sheetGenerator.render(generated);
    expect(html).toContain("$17,000"); // SUM computed + formatted
    const csv = await sheetGenerator.export!(generated, "csv");
    expect(new TextDecoder().decode(csv.bytes)).toContain("Total,17000");
  });

  it("fails closed when the model returns no JSON", async () => {
    await expect(
      generateSheetSpec(stubGemini("I could not build that."), { prompt: "x" })
    ).rejects.toMatchObject({ code: "generation_failed" });
  });
});

describe("sheet formula repair", () => {
  /** Every Excel-style error token the engine can emit; NONE may survive into a rendered sheet. */
  const ERROR_TOKENS = ["#ERR!", "#NAME?", "#REF!", "#VALUE!", "#DIV/0!", "#CYCLE!"] as const;

  /** Assert a rendered document carries no error token at all. */
  function expectNoErrorTokens(html: string): void {
    for (const token of ERROR_TOKENS) expect(html).not.toContain(token);
  }

  it("rescues $-absolute and cross-column refs so the formula stays LIVE and computes", () => {
    const n = normalizeSheetSpec({
      title: "Abs",
      sheets: [
        {
          name: "M",
          columns: [{ header: "x", type: "number" }, { header: "y", type: "number" }],
          rows: [[10, 20], [5, 15], ["=SUM($A$2:$A$3)", "=$A$2+$B$3"]]
        }
      ]
    });
    const ev = evaluateSheet(n.sheets[0]!);
    expect(ev.rows[2]![0]!.formula).toBe("SUM(A2:A3)"); // still a live formula, "$" stripped
    expect(ev.rows[2]![0]!.value).toBe(15);
    expect(ev.rows[2]![1]!.formula).toBe("A2+B3");
    expect(ev.rows[2]![1]!.value).toBe(25); // 10 + 15
    expect(ev.rows[2]![1]!.error).toBeUndefined();
  });

  it("wraps a bare-range scalar (a #VALUE!) into SUM so it stays live", () => {
    const n = normalizeSheetSpec({
      title: "Bare",
      sheets: [{ name: "M", columns: [{ header: "x", type: "number" }], rows: [[10], [20], ["=A2:A3"]] }]
    });
    const ev = evaluateSheet(n.sheets[0]!);
    expect(ev.rows[2]![0]!.formula).toBe("SUM(A2:A3)");
    expect(ev.rows[2]![0]!.value).toBe(30);
    expect(ev.rows[2]![0]!.error).toBeUndefined();
  });

  it("converts European ';' argument separators to ',' so the formula computes", () => {
    const tab = repairSheetFormulas({
      name: "M",
      columns: [{ header: "x", type: "number" }],
      rows: [[10], [20], ["=ROUND(AVERAGE(A2:A3);0)"]]
    });
    const ev = evaluateSheet(tab);
    expect(ev.rows[2]![0]!.value).toBe(15);
    expect(ev.rows[2]![0]!.error).toBeUndefined();
  });

  it("repairs an invalid-ref formula so no error token survives (unsupported fn, cross-sheet, dead column)", () => {
    // A grid whose formulas hit EVERY error class: unsupported function (#NAME?), a cross-sheet ref (#ERR!),
    // a reference to a column that does not exist (dead ref), and a divide-by-zero (#DIV/0!).
    const n = normalizeSheetSpec({
      title: "Broken",
      sheets: [
        {
          name: "M",
          columns: [
            { header: "Month", type: "text" },
            { header: "Rev", type: "currency" },
            { header: "Ratio", type: "number" }
          ],
          rows: [
            ["Jan", 1000, 0],
            ["Feb", 2000, "=B3/C2"], // divide by C2 = 0  → #DIV/0!
            ["Mar", "=NPV(0.1,B2:B3)", "=Other!B2"], // unsupported fn + cross-sheet ref
            ["Total", "=SUM(B2:B4)", "=Z2"] // valid total kept; dead-column ref Z2 repaired
          ]
        }
      ]
    });
    const ev = evaluateSheet(n.sheets[0]!);
    // NOT ONE evaluated cell carries an error token.
    for (const row of ev.rows) for (const cell of row) expect(cell.error).toBeUndefined();
    // The genuine total is untouched and still computes live.
    const total = ev.rows[3]![1]!;
    expect(total.formula).toBe("SUM(B2:B4)");
    expect(total.value).toBe(3000); // 1000 + 2000; the note says that the empty Mar Rev is not in it
    // The cells that could not be calculated are empty, and the line under the table says which and why.
    expect(n.sheets[0]!.rows.slice(1)).toEqual([["Feb", 2000, null], ["Mar", null, null], ["Total", "=SUM(B2:B4)", null]]);
    expect(n.sheets[0]!.note).toBe(
      "Empty because the formula could not be calculated: C3 (it divides by zero), B4 (it uses a function or a name that is not known here), C4 (it uses a function or a name that is not known here), C5 (it points outside the sheet). Sums without these cells: B5."
    );
    // The rendered HTML is clean of every error token.
    expectNoErrorTokens(renderSheetHtml(n, { theme: "light" }));
  });

  it("repairs a broken formula that lives in an A1 override, deleting the override", () => {
    const n = normalizeSheetSpec({
      title: "Override",
      sheets: [
        {
          name: "M",
          columns: [{ header: "x", type: "number" }, { header: "y", type: "number" }],
          rows: [[10, null], [20, null]],
          formulas: { B2: "=IF(A2>0,1,0)", B3: "=SUM($A$2:$A$3)" } // B2 unsupported → drop; B3 rescued live
        }
      ]
    });
    const ev = evaluateSheet(n.sheets[0]!);
    expect(ev.rows[0]![1]!.error).toBeUndefined();
    expect(ev.rows[0]![1]!.formula).toBeUndefined(); // override dropped to a literal
    expect(ev.rows[1]![1]!.formula).toBe("SUM(A2:A3)"); // override rescued, "$" stripped
    expect(ev.rows[1]![1]!.value).toBe(30);
    expectNoErrorTokens(renderSheetHtml(n));
  });

  it("puts no number in the place of a formula that cannot be calculated, nor of one that needs it", () => {
    const tab = repairSheetFormulas({
      name: "Loan",
      columns: [{ header: "Name", type: "text" }, { header: "Rate", type: "currency" }, { header: "Year", type: "currency" }, { header: "Mean", type: "currency" }],
      rows: [["A", "=PMT(1,2,3)", "=B2*12", "=AVERAGE(B2:B3)"], ["B", 0, "=B3*12", "=SUM(B2:B3)+C2"]],
      note: "Rates in euros."
    });
    expect(tab.rows).toEqual([["A", null, null, null], ["B", 0, "=B3*12", null]]);
    expect(tab.note).toBe(
      "Rates in euros. Empty because the formula could not be calculated: B2 (it uses a function or a name that is not known here), C2 (it needs B2), D2 (it needs B2), D3 (it needs C2)."
    );
    expect(repairSheetFormulas(tab)).toEqual(tab);
    expect(renderSheetHtml(normalizeSheetSpec({ title: "Loan", sheets: [tab] }))).toContain("C2 (it needs B2)");
  });

  it("names the first cells and the number of the others when many formulas fail", () => {
    const tab = repairSheetFormulas({ name: "Many", columns: [{ header: "x", type: "number" }], rows: Array.from({ length: 20 }, () => ["=PMT(1)"]) });
    expect(tab.rows.flat()).toEqual(Array.from({ length: 20 }, () => null));
    expect(tab.note).toMatch(/A13 \([^)]*\) and 8 more\.$/);
    expect(repairSheetFormulas({ name: "Two", columns: tab.columns, rows: [["=1+"], ["=A3"]] }).note).toBe(
      "Empty because the formula could not be calculated: A2 (it cannot be read as a formula), A3 (it needs its own result)."
    );
  });

  it("leaves a fully-valid model untouched (no regression) and is idempotent", () => {
    const once = repairSheetFormulas(MODEL_TAB);
    // Genuine formulas survive verbatim.
    expect(once.rows[2]![1]).toBe("=SUM(B2:B3)");
    expect(once.rows[0]![3]).toBe("=B2-C2");
    // Re-running the repair changes nothing (a clean tab is a fixed point).
    expect(repairSheetFormulas(once)).toEqual(once);
    const ev = evaluateSheet(once);
    expect(ev.rows[0]![3]!.value).toBe(7500);
    expect(ev.rows[2]![1]!.value).toBe(17000);
  });
});
