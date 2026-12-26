import { describe, expect, it } from "vitest";

import { sheetToCsv } from "./csv.js";
import { formatCellDisplay } from "./format.js";
import { evaluateSheet } from "./formula.js";
import { SHEET_SPEC_VERSION, type SheetSpec } from "./types.js";

/**
 * What the npm package 1.9.0 wrote into the CSV file for a column of this text, 10 and their sum: the first cell and the
 * sum. Taken from the package itself, where it was the same under every unit of this file.
 */
const PUBLISHED: Readonly<Record<string, readonly [cell: string, sum: string]>> = {
  "48": ["48", "58"],
  "-48": ["-48", "-38"],
  "1,350": ["1350", "1360"],
  "1,350.25": ["1350.25", "1360.25"],
  "1,350,000": ["1350000", "1350010"],
  $48: ["48", "58"],
  "-$48": ["-48", "-38"],
  "($48)": ["-48", "-38"],
  "48 USD": ["48 USD", "10"],
  "USD 48": ["USD 48", "10"],
  US$48: ["US$48", "10"],
  "$1,350.25": ["1350.25", "1360.25"],
  "$2.4 million": ["$2.4 million", "10"],
  $6M: ["$6M", "10"],
  "$48/month": ["$48/month", "10"],
  "2.4 million": ["2.4 million", "10"],
  "480K": ["480K", "10"],
  "(48)": ["-48", "-38"],
  "7.5%": ["0.075", "10.075"],
  "1.350,25": ["1.35025", "11.35025"],
  "1.350": ["1.35", "11.35"],
  "1.350.000": ["1.350.000", "10"],
  "2.500 EUR": ["2.500 EUR", "10"],
  "1.250 kr": ["1.250 kr", "10"],
  "50.000 ₫": ["50.000 ₫", "10"],
  "12,5": ["125", "135"],
  "-12,5": ["-125", "-115"],
  "7,5 %": ["0.75", "10.75"],
  "48 €": ["48", "58"],
  "EUR 48": ["EUR 48", "10"],
  "48 euros": ["48 euros", "10"],
  "1 350,25": ["135025", "135035"],
  "1 350": ["1350", "1360"],
  "1'350.25": ["1'350.25", "10"],
  "CHF 48": ["CHF 48", "10"],
  "£48": ["48", "58"],
  "GBP 48": ["GBP 48", "10"],
  HK$48: ["HK$48", "10"],
  "1,35,000": ["135000", "135010"],
  "₹1,35,000": ["₹1,35,000", "10"],
  "Rs 48": ["Rs 48", "10"],
  "₹6 crore": ["₹6 crore", "10"],
  "¥480": ["480", "490"],
  "￥480": ["￥480", "10"],
  "480円": ["480円", "10"],
  "JPY 480": ["JPY 480", "10"],
  "¥6億": ["¥6億", "10"],
  "48元": ["48元", "10"],
  "48万元": ["48万元", "10"],
  "₩4,800": ["₩4,800", "10"],
  "\u221248": ["\u221248", "10"],
  "00048": ["48", "58"],
  "1e3": ["1000", "1010"],
  "48 kg": ["48 kg", "10"],
  "12-34": ["12-34", "10"],
  "2025-04-03": ["2025-04-03", "10"],
  "n/a": ["n/a", "10"],
  "": ["", "10"],
};
const CELLS = Object.keys(PUBLISHED);

/** Repairs that hold under every unit: the way a number is written, not its currency. */
const NUMBER_REPAIRS: readonly { name: string; reason: string; cells: Record<string, number> }[] = [
  {
    name: "decimal comma",
    reason: "this comma cannot stand between thousands; 1.9.0 read 1.35025, 125 and 135025",
    cells: {
      "1.350,25": 1350.25,
      "12,5": 12.5,
      "-12,5": -12.5,
      "1 350,25": 1350.25,
      "7,5 %": 0.075,
    },
  },
  {
    name: "marks between thousands",
    reason: "1.9.0 left them as text, so sums did not count them",
    cells: { "1'350.25": 1350.25, "1.350.000": 1_350_000 },
  },
  {
    name: "minus sign",
    reason: "the sign that word processors write; 1.9.0 left it as text",
    cells: { "\u221248": -48 },
  },
];

/** The cells that name a currency for certain. */
const MONEY = [
  "$48",
  "-$48",
  "($48)",
  "48 USD",
  "USD 48",
  "US$48",
  "$1,350.25",
  "48 €",
  "EUR 48",
  "48 euros",
  "£48",
  "GBP 48",
  "CHF 48",
  "HK$48",
  "¥480",
  "￥480",
  "480円",
  "JPY 480",
  "48元",
  "48万元",
  "₹1,35,000",
  "Rs 48",
  "₩4,800",
  "2.500 EUR",
  "1.250 kr",
  "50.000 ₫",
];
const DOLLARS = ["$48", "-$48", "($48)", "$1,350.25"];
const US = { "48 USD": 48, "USD 48": 48, US$48: 48 };
const EUROS = { "EUR 48": 48, "48 euros": 48 };
const YEN = { "￥480": 480, "480円": 480, "JPY 480": 480 };
const RUPEES = { "₹1,35,000": 135_000, "Rs 48": 48 };

/**
 * The units that are certain. `reads`: names and signs of the same money, which 1.9.0 left as text. `asPublished`: what can
 * be the same money, so it is as before. Every other cell of `MONEY` is in another currency: it stays text, the sum leaves
 * it out and a note names it, where 1.9.0 counted "£48" as 48 dollars.
 */
const CERTAIN: readonly {
  units: readonly string[];
  reads: Record<string, number>;
  asPublished: readonly string[];
}[] = [
  { units: ["$", "Dollars", "dollar", "$/month"], reads: US, asPublished: [...DOLLARS, "HK$48"] },
  {
    units: ["USD", "usd", "US$", "美元", "USD per seat"],
    reads: US,
    asPublished: DOLLARS,
  },
  { units: ["CAD", "MXN"], reads: {}, asPublished: DOLLARS },
  { units: ["HKD", "HK$", "港元"], reads: { HK$48: 48 }, asPublished: DOLLARS },
  {
    units: ["€", "EUR", "Euro", "euros", "欧元", "€/month"],
    reads: EUROS,
    asPublished: ["48 €", "2.500 EUR"], // 2.5 or 2500, so it stays text
  },
  { units: ["£", "GBP", "pounds"], reads: { "GBP 48": 48 }, asPublished: ["£48"] },
  { units: ["¥"], reads: YEN, asPublished: ["¥480", "48元", "48万元"] },
  { units: ["JPY", "yen", "円"], reads: YEN, asPublished: ["¥480"] },
  { units: ["億円"], reads: {}, asPublished: ["¥480", "￥480", "480円", "JPY 480"] },
  {
    units: ["CNY", "Yuan", "元", "元/月"],
    reads: { "￥480": 480, "48元": 48 },
    asPublished: ["¥480", "48万元"],
  },
  { units: ["万元"], reads: { "48万元": 48 }, asPublished: ["¥480", "￥480", "48元"] },
  { units: ["₹", "INR", "Rupees", "₹/month"], reads: RUPEES, asPublished: [] },
  { units: ["PKR"], reads: { "Rs 48": 48 }, asPublished: [] },
  { units: ["₩", "KRW", "won"], reads: { "₩4,800": 4800 }, asPublished: [] },
  { units: ["CHF"], reads: { "CHF 48": 48 }, asPublished: [] },
  { units: ["AED", "zł"], reads: {}, asPublished: [] },
  { units: ["kr", "SEK"], reads: {}, asPublished: ["1.250 kr"] },
  { units: ["₫", "VND"], reads: {}, asPublished: ["50.000 ₫"] },
];

/** Units that are not certain, in many languages. Their cells, their unit and their sum are as published. */
const UNCERTAIN = [
  "million",
  "Millionen",
  "M",
  "K",
  "bn",
  "thousands",
  "cents",
  "dirham",
  "crore",
  "₹ crore",
  "lakh",
  "億",
  "百万",
  "$ million",
  "万€",
  "USD million",
  "k€",
  "Mio. €",
  "USD or EUR",
  "€/$",
  "$/€",
  "EUR/USD",
  "€ (net)",
  "cup",
  "C$",
  "R$",
  "日元",
  "韩元",
  "台币",
  "新台幣元",
  "人民币",
  "英镑",
  "ドル",
  "ユーロ",
  "달러",
  "원",
  "руб",
  "रुपये",
  "ريال",
  "kg",
  "Stück",
  "personnes",
  "個",
  "-",
  "—",
  "n/a",
  "(",
  "e",
  ".",
  ",",
  "1",
];

/** Units that leave the currency to the cells, and the sign each cell gives to its column. */
const OPEN = ["", "per seat", "per month", "/month", "/ 月"];
const SIGNS: Readonly<Record<string, readonly [sign: string, value?: number]>> = {
  $48: ["$", 48],
  "-$48": ["$", -48],
  "($48)": ["$", -48],
  "$1,350.25": ["$", 1350.25],
  "48 USD": ["$", 48],
  "USD 48": ["$", 48],
  US$48: ["$", 48],
  "48 €": ["€", 48],
  "EUR 48": ["€", 48],
  "48 euros": ["€", 48],
  "£48": ["£", 48],
  "GBP 48": ["£", 48],
  "¥480": ["¥", 480],
  "￥480": ["¥", 480],
  "480円": ["¥", 480],
  "JPY 480": ["¥", 480],
  "₹1,35,000": ["₹", 135_000],
  "₩4,800": ["₩", 4800],
  "2.500 EUR": ["€"],
  "50.000 ₫": ["₫"],
};

const numberRepair = (cell: string): number | undefined =>
  NUMBER_REPAIRS.find((repair) => cell in repair.cells)?.cells[cell];

function made(unit: string, cell: string, neighbour: number | string = 10) {
  const spec: SheetSpec = {
    version: SHEET_SPEC_VERSION,
    title: "t",
    sheets: [
      {
        name: "t",
        columns: [{ header: "Price", type: "currency", ...(unit !== "" ? { unit } : {}) }],
        rows: [[cell], [neighbour], ["=SUM(A2:A3)"]],
      },
    ],
  };
  const { columns, rows, notes, doubts } = evaluateSheet(spec.sheets[0]!);
  const [table, ...rest] = sheetToCsv(spec).split("\r\n\r\n# Notes");
  return {
    csv: table,
    csvNotes: rest.length,
    unit: columns[0]!.unit,
    // 1.9.0 wrote "CHF10"; a unit of letters now has a space behind it, and a column with cents shows them.
    shown: formatCellDisplay(rows[1]![0]!, columns[0]).replace(/ (?=\d)|\.00$/g, ""),
    notes: notes.length,
    allNotes: notes.length + doubts.length,
  };
}

/**
 * 1.9.0 wrote every unit before its amount. One without a letter or a currency sign is not shown any more, because it
 * looks like a part of the amount: "-" before 10 is minus ten.
 */
const shownUnit = (unit: string): string => (/[\p{L}\p{Sc}]/u.test(unit) ? unit : "");

const quoted = (text: string): string => (/[",]/.test(text) ? `"${text}"` : text);
const csvOf = (cell: string, sum: string): string => `Price\r\n${cell}\r\n10\r\n${sum}`;
const read = (value: number) => csvOf(String(value), String(value + 10));
/** A text that begins with a minus has an apostrophe in a CSV file. */
const asText = (cell: string) => csvOf(quoted(cell.startsWith("-") ? `'${cell}` : cell), "10");
const published = (cell: string) => {
  const value = numberRepair(cell);
  return value !== undefined
    ? read(value)
    : csvOf(quoted(PUBLISHED[cell]![0]), PUBLISHED[cell]![1]);
};

describe("an amount under a unit is the published one, but for the repairs named here", () => {
  let combinations = 0;

  it("names only repairs that differ from the published result", () => {
    const repaired: [string, number][] = [
      ...NUMBER_REPAIRS.flatMap((repair) => Object.entries(repair.cells)),
      ...CERTAIN.flatMap((group) => Object.entries(group.reads)),
    ];
    for (const [cell, value] of repaired) {
      expect(read(value), cell).not.toBe(csvOf(quoted(PUBLISHED[cell]![0]), PUBLISHED[cell]![1]));
    }
    expect(CELLS).toEqual(expect.arrayContaining(MONEY));
  });

  it.each(UNCERTAIN)("under %j, which is not certain", (unit) => {
    for (const cell of CELLS) {
      const sheet = made(unit, cell);
      expect({ cell, ...sheet }).toMatchObject({
        cell,
        csv: published(cell),
        csvNotes: 0,
        unit,
        shown: `${shownUnit(unit)}10`,
      });
      expect(sheet.allNotes).toBeLessThanOrEqual(1);
      combinations += 1;
    }
  });

  it.each(CERTAIN.flatMap(({ units, ...group }) => units.map((unit) => ({ unit, ...group }))))(
    "under $unit, which is certain",
    ({ unit, reads, asPublished }) => {
      for (const cell of CELLS) {
        const isOther = MONEY.includes(cell) && !(cell in reads) && !asPublished.includes(cell);
        const csv = cell in reads ? read(reads[cell]!) : isOther ? asText(cell) : published(cell);
        const sheet = made(unit, cell);
        const count = isOther ? 1 : 0;
        expect({ cell, ...sheet }).toMatchObject({
          cell,
          csv,
          csvNotes: count,
          unit,
          shown: `${unit}10`,
          notes: count,
        });
        expect(sheet.allNotes).toBeLessThanOrEqual(1);
        combinations += 1;
      }
    },
  );

  it.each(OPEN)("under %j, where the cells name the currency", (unit) => {
    for (const cell of CELLS) {
      const [sign, value] = SIGNS[cell] ?? [];
      const sheet = made(unit, cell);
      expect({ cell, ...sheet }).toMatchObject({
        cell,
        csv: value !== undefined ? read(value) : published(cell),
        csvNotes: 0,
        // 1.9.0 wrote "$" for every column without a unit, also for euros and for no currency at all.
        shown: `${sign ?? unit}10`,
      });
      expect(sheet.allNotes).toBeLessThanOrEqual(1);
      combinations += 1;
    }
  });

  it.each(UNCERTAIN)("under %j beside a decimal comma, which settles only a lone point", (unit) => {
    for (const cell of CELLS) {
      const value = numberRepair(cell) ?? (cell === "1.350" ? 1350 : undefined);
      const [text, sum] = PUBLISHED[cell]!;
      const total = Number(((value ?? Number(sum) - 10) + 10.5).toPrecision(12));
      const { csv, allNotes } = made(unit, cell, "10,5");
      expect({ cell, csv }).toEqual({
        cell,
        csv: `Price\r\n${quoted(value !== undefined ? String(value) : text)}\r\n10.5\r\n${total}`,
      });
      expect(allNotes).toBeLessThanOrEqual(1);
    }
  });

  it("covers every pair of a unit and a text", () => {
    const units = UNCERTAIN.length + CERTAIN.flatMap((group) => group.units).length + OPEN.length;
    expect(combinations).toBe(units * CELLS.length);
    expect(combinations).toBeGreaterThan(3000);
  });
});
