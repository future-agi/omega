import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { lineAt, markCells, placesOf, textBetween, withWord, wordAt, type DrawnRows } from "./drawn-text.js";

const piece = (x: number, text: string, goesOn = false) => ({ x, text, goesOn });
/** What stands in reverse. */
const marked = (row: string): string =>
  row.split("\u001B[7m").slice(1).map((part) => stripVTControlCharacters(part.split("\u001B[27m")[0]!)).join("");

describe("textBetween", () => {
  const rows: DrawnRows = [
    [piece(2, "The cookie is set ", true)],
    [piece(2, "twice, so the page ", true)],
    [piece(2, "goes back.")],
    [],
    [piece(2, "if (a) {")],
    [piece(2, "  go();")],
    [piece(2, "}")],
  ];

  it("gives a line that the window has broken as one line, and real lines as lines", () => {
    expect(textBetween(rows, { row: 0, col: 0 })).toBe("The cookie is set twice, so the page goes back.\n\nif (a) {\n  go();\n}");
  });

  it("begins and ends at the cells that were marked, both included", () => {
    expect(textBetween(rows, { row: 0, col: 6 }, { row: 0, col: 11 })).toBe("cookie");
    expect(textBetween(rows, { row: 0, col: 16 }, { row: 1, col: 6 })).toBe("set twice");
    expect(textBetween(rows, { row: 4, col: 2 }, { row: 5, col: 5 })).toBe("if (a) {\n  go");
  });

  it("does not take the indent of the message, but that of the code", () => {
    expect(textBetween(rows, { row: 5, col: 0 }, { row: 6, col: 99 })).toBe("  go();\n}");
  });

  it("keeps the columns of a table and joins the rest of a point", () => {
    const table: DrawnRows = [[piece(2, "apple"), piece(10, "2")], [piece(2, "pear"), piece(10, "3")]];
    expect(textBetween(table, { row: 0, col: 0 })).toBe("apple   2\npear    3");
    const point: DrawnRows = [[piece(2, "•"), piece(4, "a long ", true)], [piece(4, "point")], [piece(2, "•"), piece(4, "next")]];
    expect(textBetween(point, { row: 0, col: 0 })).toBe("• a long point\n• next");
  });

  it("leaves out who speaks and the mark of the person's words", () => {
    const labelled: DrawnRows = [[], [piece(0, "▌ omega")], [piece(2, "first")], [piece(2, "second")]];
    expect(textBetween(labelled, { row: 0, col: 0 })).toBe("first\nsecond");
    expect(textBetween([[], [piece(0, "❯"), piece(2, "why so")], [piece(2, "and why")]], { row: 0, col: 0 })).toBe("why so\nand why");
  });

  it("counts wide characters by their cells", () => {
    const wide: DrawnRows = [[piece(0, "中文字 ok 👍🏽 end")]];
    expect(textBetween(wide, { row: 0, col: 2 }, { row: 0, col: 3 })).toBe("文");
    expect(textBetween(wide, { row: 0, col: 7 }, { row: 0, col: 8 })).toBe("ok");
  });
});

describe("wordAt and lineAt", () => {
  const row = (text: string): DrawnRows => [[piece(2, text)]];
  const word = (text: string, col: number): string => {
    const found = wordAt(row(text), 0, col);
    return textBetween(row(text), { row: 0, col: found.from }, { row: 0, col: found.to });
  };
  it("takes a word, a path, an address, and not the sign behind them", () => {
    expect(word("open the door", 8)).toBe("the");
    expect(word("see src/chat/a-b.ts. Then", 12)).toBe("src/chat/a-b.ts");
    expect(word("see https://example.com/a?b=c&d#e, or not", 20)).toBe("https://example.com/a?b=c&d#e");
    expect(word("a (b) c", 5)).toBe("b");
  });
  it("takes the one cell where there is no word", () => {
    expect(wordAt(row("a b"), 0, 40)).toEqual({ from: 40, to: 40 });
  });
  it("takes the whole line, also where the window has broken it", () => {
    const rows: DrawnRows = [[piece(2, "one")], [piece(2, "a ", true)], [piece(2, "b ", true)], [piece(2, "c")], [piece(2, "two")]];
    expect(lineAt(rows, 2)).toEqual({ from: 1, to: 3 });
    expect(lineAt(rows, 4)).toEqual({ from: 4, to: 4 });
  });
});

describe("the marks on a painted row", () => {
  it("reverses the marked cells, no blank before or behind the text, and keeps the letters and colours", () => {
    const painted = "  \u001B[31mred\u001B[39m and plain   ";
    expect(marked(markCells(painted, 0, Infinity))).toBe("red and plain");
    expect(marked(markCells(painted, 3, 6))).toBe("ed a");
    expect(stripVTControlCharacters(markCells(painted, 3, 6))).toBe(stripVTControlCharacters(painted));
    expect(markCells(painted, 3, 6)).toContain("\u001B[31m");
  });
  it("finds text that Ink puts to its column", () => {
    const painted = "  a   \u001B[7G👍🏽 b";
    expect(marked(markCells(painted, 6, 7))).toBe("👍🏽");
    expect(markCells(painted, 90, 99)).toContain("\u001B[7G");
  });
  it("writes a short word behind a row, in place of its last parts where there is no room", () => {
    expect(withWord("  shop, main", ["Copied"], 60)).toBe("  shop, main\u001B[13G\u001B[0m\u001B[K · Copied");
    expect(withWord("  shop · 0123456789", ["Copied"], 20)).toBe("  shop · 0123456789\u001B[7G\u001B[0m\u001B[K · Copied");
    expect(withWord("", ["Copied"], 60)).toBe("  Copied");
  });
  it("takes the shorter word before anything gives way", () => {
    const row = "  shop, main · stand-in · 15 tokens";
    const start = (columns: number): number => Number(/\u001B\[(\d+)G/u.exec(withWord(row, ["Copied, if your terminal allows it", "Copied?"], columns))![1]) - 1;
    expect(start(row.length + 10)).toBe(row.length);
    expect(start(row.length + 9)).toBe("  shop, main · stand-in".length);
  });
  it("is left out in a low window where what runs or the context would have to give way", () => {
    const words = ["Copied, if your terminal allows it", "Copied?"], kept = "  asks first · npm run dev, 12m · 62% context left";
    expect(withWord(`${kept} · shop · stand-in`, words, 77, true)).toContain("\u001B[58G\u001B[0m\u001B[K · Copied?");
    expect(withWord(`${kept} · shop`, words, 60, true)).toContain("\u001B[51G\u001B[0m\u001B[K · Copied?");
    expect(withWord(`${kept} · shop`, words, 59, true)).toBe(`${kept} · shop`);
    expect(withWord("  asks first · npm run dev, 12m", words, 40, true)).toBe("  asks first · npm run dev, 12m");
  });
  it("never covers what Omega may do: a shorter word, or none", () => {
    const row = "  asks first · 100% context left";
    const words = ["Copied, if your terminal allows it", "Copied?"];
    const shown = (columns: number): string => /m\u001B\[K · (.*)$/u.exec(withWord(row, words, columns))?.[1] ?? "";
    expect([80, 69, 68, 22, 21].map(shown)).toEqual([words[0], words[0], words[1], words[1], ""]);
    for (let columns = 10; columns < 90; columns += 1) {
      const start = /\u001B\[(\d+)G/u.exec(withWord(row, words, columns))?.[1];
      if (start !== undefined) expect(Number(start) - 1, `${columns} columns`).toBeGreaterThanOrEqual("  asks first".length);
    }
  });
});

describe("placesOf", () => {
  it("finds words over a break of the window, in a table, and among wide letters, whatever their capitals", () => {
    const rows: DrawnRows = [
      [piece(0, "\u276F"), piece(2, "The Cookie is set ", true)],
      [piece(2, "twice")],
      [piece(2, "apple"), piece(10, "2")],
      [piece(2, "\u4E2D\u6587\u5B57 and \u4E2D\u6587")],
    ];
    expect(placesOf(rows, "SET TWICE")).toEqual([{ from: { row: 0, col: 16 }, to: { row: 1, col: 6 } }]);
    expect(placesOf(rows, "apple 2")).toEqual([{ from: { row: 2, col: 2 }, to: { row: 2, col: 10 } }]);
    expect(placesOf(rows, "\u6587")).toEqual([
      { from: { row: 3, col: 4 }, to: { row: 3, col: 5 } },
      { from: { row: 3, col: 15 }, to: { row: 3, col: 16 } },
    ]);
    expect(placesOf(rows, "\u276F")).toEqual([]);
    expect(placesOf(rows, "")).toEqual([]);
  });
});
