import { describe, expect, it } from "vitest";

import { formatCellDisplay } from "./format.js";
import { evaluateSheet } from "./formula.js";
import { sheetToCsv } from "./csv.js";
import { renderSheetHtml } from "./render.js";
import { SHEET_SPEC_VERSION, type CellValue, type SheetColumn, type SheetSpec } from "./types.js";
import { sheetToXlsx } from "./xlsx.js";

function columnSpec(column: Partial<SheetColumn>, cells: readonly CellValue[]): SheetSpec {
  return {
    version: SHEET_SPEC_VERSION,
    title: "t",
    sheets: [
      {
        name: "t",
        columns: [{ header: "Price", type: "currency", ...column }],
        rows: cells.map((cell) => [cell]),
      },
    ],
  };
}

/** What the preview shows, the values, the notes and the number format of the first data cell in the workbook. */
function read(column: Partial<SheetColumn>, cells: readonly CellValue[]) {
  const spec = columnSpec(column, cells);
  const sheet = evaluateSheet(spec.sheets[0]!);
  const xml = Buffer.from(sheetToXlsx(spec)).toString("utf8");
  const style = Number(/<c r="A2" s="(\d+)"/.exec(xml)?.[1]);
  const formatId = [...xml.slice(xml.indexOf("<cellXfs")).matchAll(/<xf numFmtId="(\d+)"/g)][
    style
  ]?.[1];
  const format = new RegExp(`numFmtId="${formatId}" formatCode="([^"]*)"`)
    .exec(xml)?.[1]!
    .replace(/&quot;/g, '"');
  return {
    shown: sheet.rows.map((row) => formatCellDisplay(row[0]!, sheet.columns[0]!)),
    values: sheet.rows.map((row) => row[0]!.value),
    notes: sheet.notes,
    doubts: sheet.doubts,
    format,
    xml,
  };
}

/** The number of each `<c><f>…</f><v>…</v></c>` and `<c><v>…</v></c>` of a workbook. */
const savedNumbers = (xml: string): number[] =>
  [...xml.matchAll(/<v>([^<]*)<\/v>/g)].map((match) => Number(match[1]));

describe("a percentage written as text", () => {
  it.each<[Partial<SheetColumn>, string, string]>([
    [{ type: "percent", unit: "%" }, "8.0%", "12.5%"],
    [{ type: "percent" }, "8.0%", "12.5%"],
    // Not "0.08 %": a number column shows the value that the formulas count with.
    [{ type: "number", unit: "%" }, "0.08", "0.13"],
    [{ type: "number", unit: "% of sales" }, "0.08", "0.13"],
  ])("is a share of one in the formulas over %j", (rate, first, second) => {
    const spec: SheetSpec = {
      ...columnSpec({}, []),
      sheets: [
        {
          name: "t",
          columns: [
            { header: "Amount", type: "currency", unit: "$" },
            { header: "Rate", type: "number", ...rate },
            { header: "Tax", type: "currency", unit: "$", decimals: 2 },
          ],
          rows: [
            [1000, "8%", "=A2*B2"],
            [500, "12.5%", "=A3*B3"],
            [null, null, "=SUM(C2:C3)"],
          ],
        },
      ],
    };
    const { columns, rows } = evaluateSheet(spec.sheets[0]!);
    const shown = rows.map((row) => row.map((cell, c) => formatCellDisplay(cell, columns[c]!)));
    expect(shown).toEqual([
      ["$1,000", first, "$80.00"],
      ["$500", second, "$62.50"],
      ["", "", "$142.50"],
    ]);
    const xml = Buffer.from(sheetToXlsx(spec)).toString("utf8");
    expect(savedNumbers(xml)).toEqual([1000, 0.08, 80, 500, 0.125, 62.5, 142.5]);
    expect(sheetToCsv(spec)).toBe("Amount,Rate,Tax\r\n1000,0.08,80\r\n500,0.125,62.5\r\n,,142.5");
  });

  it.each<SheetColumn["type"]>(["percent", "number"])(
    "stays text as a word in a %s column",
    (type) => {
      expect(read({ type, unit: "percent" }, ["8 percent"]).values).toEqual(["8 percent"]);
    },
  );
});

describe("an amount shows its own currency", () => {
  it.each<[Partial<SheetColumn>, CellValue, string, string]>([
    [{ unit: "€" }, 1200, "€1,200", '"€"#,##0'],
    [{ unit: "£" }, 12.5, "£12.50", '"£"#,##0.00'],
    [{ unit: "₹", decimals: 1 }, 3, "₹3.0", '"₹"#,##0.0'],
    [{ unit: "¥" }, 5000, "¥5,000", '"¥"#,##0'],
    [{ unit: "$" }, -5, "-$5", '"$"#,##0'],
    [{ unit: "CHF" }, 5, "CHF 5", '"CHF "#,##0'],
    [{}, 5, "5", "#,##0"],
    [{}, "€1.234,56", "€1,234.56", '"€"#,##0.00'],
    [{ type: "number", unit: "kg", decimals: 1 }, 3, "3.0 kg", '#,##0.0" kg"'],
    [{ type: "percent", decimals: 0 }, 0.12, "12%", "#,##0%"],
  ])("%j %j", (column, cell, shown, format) => {
    expect(read(column, [cell])).toMatchObject({ shown: [shown], format });
  });

  it("tells the workbook where its number formats are", () => {
    const { xml } = read({ unit: "€" }, [1]);
    expect(xml).toMatch(
      /<Relationship Id="rId2" Type="[^"]*\/relationships\/styles" Target="styles.xml"\/>/,
    );
  });

  it.each<[Partial<SheetColumn>, CellValue[], CellValue[], string]>([
    [{ unit: "€" }, ["7 EUR", "EUR 1.234,50", "€5"], [7, 1234.5, 5], '"€"#,##0.00'],
    [{ unit: "£" }, ["GBP 10", "1,200 gbp"], [10, 1200], '"£"#,##0'],
    [{ unit: "₹" }, ["Rs 500", "Rs. 1,200", "INR 5"], [500, 1200, 5], '"₹"#,##0'],
    [{ unit: "¥" }, ["3,000円", "JPY 5"], [3000, 5], '"¥"#,##0'],
    [{ unit: "$" }, ["$1,200 USD"], [1200], '"$"#,##0'],
    [{}, ["7 EUR", "5 €"], [7, 5], '"€"#,##0'],
  ])("%j reads %j with the name of the currency", (column, cells, values, format) => {
    expect(read(column, cells)).toMatchObject({ values, format, notes: [] });
  });

  it("does not take the name of another currency for its own", () => {
    const { values, notes } = read({ unit: "€" }, ["GBP 10", "7 EURO", "CAD 5"]);
    expect(values).toEqual(["GBP 10", 7, "CAD 5"]);
    expect(notes).toEqual([
      expect.stringMatching(/"GBP 10" is in another currency.* The same holds for 1 more/),
    ]);
    expect(read({ unit: "$" }, ["CAD 5"])).toMatchObject({ values: ["CAD 5"], notes: [] });
    // A sign can mean the dollar of the column, a name cannot.
    expect(read({ unit: "CAD" }, ["USD 5", "$1,200 USD", "$7"]).values).toEqual([
      "USD 5",
      "$1,200 USD",
      7,
    ]);
    expect(read({ unit: "CNY" }, ["JPY 5", "3,000円", "¥7"]).values).toEqual([
      "JPY 5",
      "3,000円",
      7,
    ]);
    expect(read({}, ["$5 EUR"]).values).toEqual(["$5 EUR"]);
    expect(read({ unit: "kr" }, ["5 kr", "DKK 5"])).toMatchObject({
      values: [5, "DKK 5"],
      notes: [],
    });
  });

  it.each<[string, CellValue[], CellValue[]]>([
    ["Euro", ["€5", "€7", "5 EUR"], [5, 7, 5]],
    ["euros", ["5 €"], [5]],
    ["pounds", ["£5", "£1,200"], [5, 1200]],
    ["yen", ["¥500", "￥1,200", "3,000円"], [500, 1200, 3000]],
    ["¥", ["￥500"], [500]],
    ["Yuan", ["¥500"], [500]],
    ["rupees", ["₹500", "Rs 1,200"], [500, 1200]],
    ["PKR", ["Rs 500"], [500]],
    ["dollars", ["$1,200", "$5", "USD 5", "1,200"], [1200, 5, 5, 1200]],
    ["usd", ["$1,200", "$5"], [1200, 5]],
    ["US$", ["USD 5", "$1,200"], [5, 1200]],
    ["MXN", ["$1,200"], [1200]],
    ["pesos", ["$1,200"], [1200]],
    ["美元", ["$5", "$1,200"], [5, 1200]],
    ["欧元", ["€5", "€7"], [5, 7]],
    ["港元", ["$5", "HK$7"], [5, 7]],
    ["新台幣元", ["$5"], [5]],
    ["韩元", ["¥5"], [5]],
    ["CAD", ["$1,200"], [1200]],
    ["KRW", ["₩1,200"], [1200]],
    ["USD per seat", ["$5"], [5]],
  ])("an amount in %s is counted for %j", (unit, cells, values) => {
    expect(read({ unit }, cells)).toMatchObject({ values, notes: [] });
  });

  it.each<[string, CellValue]>([
    ["Euro", "$5"],
    ["dollars", "€5"],
    ["yen", "₩500"],
    ["PKR", "₹500"],
    ["MXN", "USD 5"],
    ["CHF", "€5"],
    ["美元", "€5"],
    ["万元", "$5"],
    ["AED", "$5"],
    ["kr", "€5"],
  ])("an amount in %s is another one than %s", (unit, cell) => {
    const { values, notes } = read({ unit }, [cell, 7]);
    expect(values).toEqual([cell, 7]);
    expect(notes).toEqual([expect.stringContaining(`"${cell}" is in another currency`)]);
  });

  it.each([
    ["", '"$"#,##0'],
    [" ", '"$"#,##0'],
    ["per seat", '"$"#,##0'],
    ["per pound", '"$"#,##0'],
    ["/month", '"$"#,##0'],
  ])("takes the currency from the cells when the unit %j names none", (unit, format) => {
    const made = read({ unit }, ["$5", 7, "=SUM(A2:A3)"]);
    expect(made).toMatchObject({
      values: [5, 7, 12],
      shown: ["$5", "$7", "$12"],
      notes: [],
      format,
    });
  });

  // A given unit is never replaced: "$1.2 million" under "million" is not $1.20, and 50 cents are not $50.
  it.each<[string, CellValue[], CellValue[], string[]]>([
    [
      "million",
      ["$1.2 million", "$3.4 million"],
      ["$1.2 million", "$3.4 million", 0],
      ["$1.2 million", "$3.4 million", "million 0"],
    ],
    ["K", ["$450K", 12], ["$450K", 12, 12], ["$450K", "K 12", "K 12"]],
    ["thousands", [5, "$7"], [5, 7, 12], ["thousands 5", "thousands 7", "thousands 12"]],
    ["cents", ["$5", 50], [5, 50, 55], ["cents 5", "cents 50", "cents 55"]],
    ["USD or EUR", ["$5", "€7"], [5, 7, 12], ["USD or EUR 5", "USD or EUR 7", "USD or EUR 12"]],
    ["€/$", ["$5", "€7"], [5, 7, 12], ["€/$5", "€/$7", "€/$12"]],
    ["-", ["-5", "-$3", 10], [-5, -3, 10, 2], ["-5", "-3", "10", "2"]],
    ["(", ["(5)", "7"], [-5, 7, 2], ["-5", "7", "2"]],
    ["kg", ["5 kg", "7"], ["5 kg", 7, 7], ["5 kg", "kg 7", "kg 7"]],
  ])("keeps the unit %j and reads its cells as before", (unit, cells, values, shown) => {
    const sum = `=SUM(A2:A${cells.length + 1})`;
    expect(read({ unit }, [...cells, sum])).toMatchObject({ values, shown, notes: [], doubts: [] });
  });

  it("looks at no currency in a percent column", () => {
    expect(read({ type: "percent" }, ["$5", "€6"])).toMatchObject({ values: [5, 6], notes: [] });
    expect(read({ type: "percent", unit: "€" }, ["$5"])).toMatchObject({ values: [5], notes: [] });
  });

  it("does not add two currencies when the column names none", () => {
    const { values, shown, notes } = read({}, ["$5", "€6", 7, "=SUM(A2:A4)"]);
    expect(values).toEqual(["$5", "€6", 7, 7]);
    expect(shown).toEqual(["$5", "€6", "7", "7"]);
    expect(notes).toEqual([
      'Price: "$5" is one of several currencies in this column, so it stays text and sums leave it out. Give each currency its own column to count it. The same holds for 1 more in this column.',
    ]);
  });

  it("leaves the name of money that settles no currency alone", () => {
    const cells = ["5 pounds", "PHP 8", "C$5", "Rs 500", "5万円"];
    expect(read({ type: "number" }, cells)).toMatchObject({ values: cells, notes: [] });
  });

  it.each([
    [`-${" ".repeat(29)}1${" ".repeat(28)}+`],
    [`-${"\u00a0".repeat(29)}1${"\u00a0".repeat(28)}+`],
    [`a${" ".repeat(28)}1${" ".repeat(28)}(`],
    [`$${" ".repeat(25)}1 200 300${" ".repeat(18)}(1)`],
    [`Net${" ".repeat(20)}1200${" ".repeat(20)}(est.)`],
    [`1${".,".repeat(28)}(`],
  ])("takes no time over a column of %j", (text) => {
    const cells = Array<string>(400).fill(text);
    const start = performance.now();
    expect(evaluateSheet(columnSpec({ unit: "$" }, cells).sheets[0]!).rows[399]![0]!.value).toBe(
      text,
    );
    expect(performance.now() - start).toBeLessThan(500); // the first one took four minutes
  });

  it("takes no longer over marks behind a digit than over plain amounts", () => {
    /** The best of three runs, so a busy machine does not decide. */
    const time = (text: string): number => {
      const tab = columnSpec({ unit: "$" }, Array<string>(40_000).fill(text)).sheets[0]!;
      const runs = [1, 2, 3].map(() => {
        const start = performance.now();
        evaluateSheet(tab);
        return performance.now() - start;
      });
      return Math.min(...runs);
    };
    expect(time(`1${". ".repeat(28)}(`)).toBeLessThan(3.5 * time("$1,200")); // it took six times as long
  });

  it("reads an amount with any number of spaces in it", () => {
    const cells = [`$${" ".repeat(70)}1.200,50`, "1  200,50", "12 \u00a0 EUR"];
    expect(read({}, cells.slice(0, 2)).values).toEqual([1200.5, 1200.5]);
    expect(read({ unit: "€" }, cells.slice(2)).values).toEqual([12]);
  });

  it("reads an amount of up to sixty characters", () => {
    const amount = (length: number): string => `${"1".repeat(length - 2)},5`;
    // A longer one is read as 1.9.0 read it, without its comma.
    const [longest, longer] = read({ type: "number" }, [amount(60), amount(61)]).values;
    expect(longest).toBeCloseTo(Number(`${"1".repeat(58)}.5`), -45);
    expect(longer).toBe(Number(`${"1".repeat(59)}5`));
  });

  it("takes no time over a long text that begins like an amount", () => {
    const text = `1${" ".repeat(200_000)}(`;
    const start = performance.now();
    expect(read({ unit: "€" }, [text]).values).toEqual([text]);
    expect(performance.now() - start).toBeLessThan(10_000); // it took hours
  }, 20_000);

  it("shows a very long unit up to its fortieth character", () => {
    const { shown, xml } = read({ unit: "&a".repeat(25_000) }, [5]);
    expect(shown).toEqual([`${"&a".repeat(20)} 5`]);
    expect(xml.length).toBeLessThan(20_000);
  });

  it("does not count an amount in another currency", () => {
    const { values, notes } = read({ unit: "€" }, ["€5", "£6", "=SUM(A2:A3)"]);
    expect(values).toEqual([5, "£6", 5]);
    expect(notes).toEqual([
      'Price: "£6" is in another currency, so it stays text and sums leave it out. Give each currency its own column to count it.',
    ]);
  });
});

it("the CSV file has the figures it always had, and all of a large amount", () => {
  const cells = [
    "=1/3",
    "=2000000/7",
    0.1 + 0.2,
    "=123456789012.34*1",
    98765432109.87,
    1234567890123,
  ];
  const spec = columnSpec({ type: "number" }, cells);
  expect(sheetToCsv(spec)).toBe(
    // 1.9.0 wrote the last three as 123456789012, 98765432109.9 and 1234567890120.
    "Price\r\n0.333333333333\r\n285714.285714\r\n0.3\r\n123456789012.34\r\n98765432109.87\r\n1234567890123",
  );
  const xml = Buffer.from(sheetToXlsx(spec)).toString("utf8");
  expect(savedNumbers(xml).slice(0, 2)).toEqual([0.333333333333333, 285714.285714286]);
});

describe("numbers written in the way of a country", () => {
  it.each<[string, Partial<SheetColumn>, CellValue[], CellValue[]]>([
    ["German", {}, ["1.234,56", "7.890", "12,5"], [1234.56, 7890, 12.5]],
    ["English", {}, ["1,234.56", "7,890"], [1234.56, 7890]],
    ["French", {}, ["1 234,56", "1\u202f234,5"], [1234.56, 1234.5]],
    ["Swiss", {}, ["1'234.50"], [1234.5]],
    ["Indian", {}, ["12,34,567.89", "1,23,456"], [1234567.89, 123456]],
    ["dollars", {}, ["$1,200"], [1200]],
    ["percent", { type: "percent" }, ["8%", "7,5 %"], [0.08, 0.075]],
    ["negative", { unit: "€" }, ["(300)", "-5,50 €", "\u22125"], [-300, -5.5, -5]],
    ["decimals first", {}, [".5", "$.50"], [0.5, 0.5]],
    ["a name with a point", { unit: "₹" }, ["Rs.500", "Rs .5"], [500, 0.5]],
    ["two signs", {}, ["-$-5", "(\u22125)", "(5"], ["-$-5", "(\u22125)", "(5"]],
    [
      "as before",
      { type: "number" },
      ["00123", "1e3", "1,23,45", "12-34"],
      [123, 1000, 12345, "12-34"],
    ],
  ])("%s", (_, column, cells, values) => {
    expect(read(column, cells).values).toEqual(values);
  });

  it("reads a lone number as before, and says in the preview and the workbook what else it can mean", () => {
    const spec = columnSpec({ unit: "€" }, ["1.234", "5.678", "2,500", 10]);
    const { values, notes, doubts, xml } = read({ unit: "€" }, ["1.234", "5.678", "2,500", 10]);
    expect(values).toEqual([1.234, 5.678, 2500, 10]);
    expect(notes).toEqual([]);
    const doubt =
      'Price: "1.234" is read as 1.234, but it can also mean 1234. Enter it as a number to be sure. 1 more in this column can be read in two ways.';
    expect(doubts).toEqual([doubt]);
    expect(xml).toContain('<sheet name="Notes"');
    expect(xml).toContain("t: Price: ");
    expect(renderSheetHtml(spec)).toContain("but it can also mean 1234");
    expect(sheetToCsv(spec)).toBe("Price\r\n1.234\r\n5.678\r\n2500\r\n10");
    expect(read({ unit: "€" }, ["1.234", "0.5"])).toMatchObject({
      values: [1.234, 0.5],
      doubts: [],
    });
    expect(read({ unit: "€" }, ["1,234"])).toMatchObject({ values: [1234], notes: [], doubts: [] });
    expect(read({ unit: "€" }, ["Rs. 1.234", "Rs. 5"]).values).toEqual(["Rs. 1.234", "Rs. 5"]);
  });

  it.each<[string | undefined, string[], string]>([
    ["€", ["2.500 EUR", "1.200 EUR"], "2.5 or 2500"],
    ["Rs", ["Rs. 1.234", "Rs. 7"], "1.234 or 1234"],
    [undefined, ["50.000 ₫", "20.000 ₫"], "50 or 50000"],
    ["₫", ["50.000 ₫"], "50 or 50000"],
    ["kr", ["1.250 kr"], "1.25 or 1250"],
    ["DKK", ["1.250 DKK"], "1.25 or 1250"],
    ["₺", ["₺1.250"], "1.25 or 1250"],
    ["zł", ["2.500 zł"], "2.5 or 2500"],
    ["CHF", ["CHF 2.500"], "2.5 or 2500"],
    ["COP", ["COP 2.500"], "2.5 or 2500"],
    ["IDR", ["IDR 50.000"], "50 or 50000"],
    ["€", ["12,3456 EUR"], "12.3456 or 123456"],
    ["€", ["7,200 EUR", "10,5"], "7200 or 7.2"],
  ])(
    "under %j keeps %j as text, as it always was, until its way to write it is certain",
    (unit, cells, meanings) => {
      const column = unit === undefined ? {} : { unit };
      const { values, notes, doubts, xml } = read(column, [...cells, "=SUM(A2:A2)"]);
      expect(values.slice(0, 1)).toEqual([cells[0]]);
      expect(values.at(-1)).toBe(0);
      expect(notes).toEqual([]);
      expect(doubts).toEqual([
        expect.stringContaining(
          `Price: "${cells[0]}" can mean ${meanings}, so it stays text and sums leave it out. Enter it as a number to be sure.`,
        ),
      ]);
      expect(xml).toContain(`>${cells[0]}</t>`);
      expect(sheetToCsv(columnSpec(column, cells))).not.toContain("Notes");
    },
  );

  it("reads such a text when another cell shows its way", () => {
    expect(read({ unit: "€" }, ["2.500 EUR", "10,5"])).toMatchObject({
      values: [2500, 10.5],
      doubts: [],
    });
    expect(read({ unit: "€" }, ["2.500 EUR", "9.5 EUR"])).toMatchObject({
      values: [2.5, 9.5],
      doubts: [],
    });
    expect(read({ unit: "€" }, ["2,500 EUR", "900 EUR"])).toMatchObject({
      values: [2500, 900],
      doubts: [],
    });
  });

  it("reads four digits behind a comma as decimals, and says that they can be a group", () => {
    const { values, doubts } = read({ unit: "€" }, ["1,0850", "12,3456", "0,1234", "1.234,5678"]);
    expect(values).toEqual([1.085, 12.3456, 0.1234, 1234.5678]);
    expect(doubts).toEqual([
      'Price: "1,0850" is read as 1.0850, but it can also mean 10850. Enter it as a number to be sure. 1 more in this column can be read in two ways.',
    ]);
  });

  it("reads billions with points between their groups", () => {
    const cells = ["1.000.000.000", "1.200.000.000", "2.150.125.100", "=SUM(A2:A4)"];
    expect(read({ unit: "€" }, cells)).toMatchObject({
      values: [1_000_000_000, 1_200_000_000, 2_150_125_100, 4_350_125_100],
      notes: [],
      doubts: [],
    });
  });

  it("names an amount in another currency also at the end of the CSV file", () => {
    const spec = columnSpec({ unit: "€" }, ["£6", "1.234"]);
    const { notes, doubts } = read({ unit: "€" }, ["£6", "1.234"]);
    expect(notes).toHaveLength(1);
    expect(doubts).toEqual([]); // one note for a column
    const table = "Price\r\n£6\r\n1.234";
    expect(sheetToCsv(spec)).toBe(
      `${table}\r\n\r\n# Notes\r\n"t: ${notes[0]!.replace(/"/g, '""')}"`,
    );
    expect(sheetToCsv(spec, { sheetIndex: 0 })).toBe(table); // one table for a program to read
  });

  it("does not take the way of another currency's amount for its own", () => {
    expect(read({ unit: "$" }, ["€10,5", "1.234"]).values).toEqual(["€10,5", 1.234]);
  });

  it.each<[string | undefined, CellValue[], CellValue[], string[]]>([
    // The comma of "10,5" is a decimal mark, so the point in "1.234" is none.
    ["€", ["10,5", "1.234"], [10.5, 1234], []],
    ["cents", ["10,5", "€1.234"], [10.5, 1234], []],
    // Two points can only stand between thousands.
    ["€", ["1.234", "1.234.567", "=SUM(A2:A3)"], [1234, 1_234_567, 1_235_801], []],
    // But "1,234" and "$1,200" were read right before; one other cell does not make them a thousand times smaller.
    [
      "$",
      ["10,5", "$1,200"],
      [10.5, 1200],
      ['"$1,200" is read as 1200, but it can also mean 1.200'],
    ],
    ["K", ["$1,200", 5, "10,5"], [1200, 5, 10.5], ['"$1,200" is read as 1200']],
    [undefined, ["2.500", "$1,200", "10,5"], [2500, 1200, 10.5], ['"$1,200" is read as 1200']],
    ["€", ["10.5", "1,234"], [10.5, 1234], []],
    ["€", ["10,5", "1200", "1 200"], [10.5, 1200, 1200], []],
  ])("under %j the column %j settles only a point", (unit, cells, values, doubts) => {
    const column = read(unit === undefined ? {} : { unit }, cells);
    expect(column).toMatchObject({ values, notes: [] });
    expect(column.doubts).toEqual(doubts.map((doubt) => expect.stringContaining(doubt)));
  });

  it("settles nothing when the column has both ways", () => {
    expect(read({}, ["1.234,56", "1,234.56", "7.890"]).values).toEqual([1234.56, 1234.56, 7.89]);
  });
});
