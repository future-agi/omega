import { describe, expect, it } from "vitest";

import { sheetToXlsx } from "./xlsx.js";
import { SHEET_SPEC_VERSION, type SheetTab } from "./types.js";

/** The parts of a stored (uncompressed) workbook, as text. */
function workbookParts(sheets: SheetTab[]): string {
  return Buffer.from(sheetToXlsx({ version: SHEET_SPEC_VERSION, title: "t", sheets })).toString(
    "utf8",
  );
}

function tabNamesOf(names: readonly string[]): string[] {
  const xml = workbookParts(
    names.map((name) => ({ name, columns: [{ header: "x", type: "text" }], rows: [["v"]] })),
  );
  return [...xml.matchAll(/<sheet name="([^"]*)"/g)].map((match) =>
    match[1]!.replace(/&apos;|&#39;/g, "'"),
  );
}

describe("a workbook that Excel opens without a repair", () => {
  it("gives every tab its own name", () => {
    expect(tabNamesOf(["Sales", "sales", "SALES", "Costs"])).toEqual([
      "Sales",
      "sales (2)",
      "SALES (3)",
      "Costs",
    ]);
    const long = "Quarterly revenue by region and product";
    expect(tabNamesOf([`${long} 1`, `${long} 2`])).toEqual([
      long.slice(0, 31),
      "Quarterly revenue by region (2)",
    ]);
    // A made name never takes the name of a later tab twice.
    expect(
      new Set(tabNamesOf(["A", "A", "A (2)", "a (2)"]).map((name) => name.toLowerCase())).size,
    ).toBe(4);
  });

  it("writes only names that Excel accepts", () => {
    expect(
      tabNamesOf(["a/b\\c:d*e?[f]", "'quoted'", "History", "", "\u0007", "tab\tand\nline"]),
    ).toEqual(["a b c d e  f", "quoted", "History (2)", "Sheet4", "Sheet5", "tab and line"]);
    const cut = tabNamesOf([`${"x".repeat(30)}😀`])[0]!;
    expect(cut).toBe("x".repeat(30)); // never half an emoji
    expect(tabNamesOf(["予算", "बजट"])).toEqual(["予算", "बजट"]);
  });

  it("drops the characters that XML does not allow and keeps the rest of the text", () => {
    const xml = workbookParts([
      {
        name: "x",
        columns: [{ header: "h\u0000", type: "text" }],
        rows: [["a\u0001b\u000Bc\uFFFEd\uD800e\r\nf\tg <&> 😀"]],
      },
    ]);
    expect(xml).toContain(">h</t>");
    expect(xml).toContain(">abcde\nf\tg &lt;&amp;&gt; 😀</t>");
  });

  it("keeps a text that looks like the format's own escape", () => {
    const xml = workbookParts([
      { name: "x", columns: [{ header: "h", type: "text" }], rows: [["_x0041_ and _x"]] },
    ]);
    expect(xml).toContain(">_x005F_x0041_ and _x</t>");
  });

  it("cuts a text at the length of a cell", () => {
    const xml = workbookParts([
      { name: "x", columns: [{ header: "h", type: "text" }], rows: [["y".repeat(40_000)]] },
    ]);
    expect(/>(y+)</.exec(xml)![1]).toHaveLength(32_767);
  });
});
