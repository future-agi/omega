import { styledCharsFromTokens, styledCharsToString, tokenize } from "@alcalzone/ansi-tokenize";
import wrapAnsi from "wrap-ansi";
import { afterEach, describe, expect, it } from "vitest";
import { mostCells } from "./approval-card-cells.js";
import { planApprovalCard } from "./approval-card-layout.js";
import { approvalCellWidth, releaseApprovalRows, wrapWords } from "./approval-card-text.js";

afterEach(releaseApprovalRows);

/** The layout as it was before rows were kept: every line through the tokenizer, nothing remembered. */
const cells = (text: string): number =>
  styledCharsFromTokens(tokenize(text)).reduce((sum, { value }) => sum + mostCells(value), 0);
const units = (line: string, columns: number) =>
  styledCharsFromTokens(tokenize(line)).flatMap((character) => {
    if (mostCells(character.value) <= columns) return [character];
    const split = wrapAnsi(styledCharsToString([character]), 1, { hard: true, trim: false })
      .split("\n")
      .flatMap((piece) => styledCharsFromTokens(tokenize(piece)));
    return split.length > 1 &&
      split.map(({ value }) => value).join("") === character.value &&
      split.every(({ value }) => mostCells(value) < mostCells(character.value))
      ? split
      : [character];
  });
function wordsBefore(line: string, columns: number): string[] {
  if (cells(line) <= columns) return [line];
  const all = units(line, columns);
  const isSpace = (index: number): boolean => all[index]?.value === " ";
  const text = (from: number, to?: number): string => styledCharsToString(all.slice(from, to));
  const rows: string[] = [];
  let start = 0;
  while (start < all.length) {
    let end = start;
    let used = 0;
    let space = -1;
    let content = false;
    for (; end < all.length; end += 1) {
      if (isSpace(end) && content) space = end;
      const width = mostCells(all[end]!.value);
      if (used + width > columns) break;
      content ||= !isSpace(end);
      used += width;
    }
    if (end === all.length) {
      rows.push(text(start));
      break;
    }
    let next = space;
    while (space >= 0 && isSpace(next)) next += 1;
    let word = 0;
    for (let i = next; space >= 0 && next < end && i < all.length && !isSpace(i); i += 1) {
      word += mostCells(all[i]!.value);
    }
    if (space > start && word <= columns) {
      let last = space;
      while (last > start && isSpace(last - 1)) last -= 1;
      rows.push(text(start, last));
      start = next;
    } else {
      end = Math.max(start + 1, end);
      rows.push(text(start, end));
      start = end;
    }
  }
  return rows;
}

function randomLines(count: number, pieces: readonly string[], seed: number): string[] {
  let state = seed;
  const next = (below: number): number => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: next(40) }, () => pieces[next(pieces.length)]!).join(""),
  );
}

const PLAIN = [
  " ",
  " ",
  "  ",
  "     ",
  "a",
  "of",
  "word",
  "{};",
  "longer-word",
  "x".repeat(23),
  "~",
  "\\n",
  "[31m",
];
const WIDE = [
  ...PLAIN,
  "é",
  "世界",
  "한",
  "👩‍👩‍👧",
  "🇩🇪",
  "e\u0301",
  "\\u200b",
  "─",
  "क्षि",
  "ﬁ",
  "\u0600",
  "…",
];

describe("the rows of a card are the same as without the shortcuts", () => {
  it.each([
    ["plain text", PLAIN, 11],
    ["wide letters, marks, emoji", WIDE, 12],
  ])(
    "%s",
    (_name, pieces, seed) => {
      for (const line of randomLines(250, pieces, seed)) {
        expect(approvalCellWidth(line)).toBe(cells(line));
        for (const width of [1, 2, 7, 20, 53, 103]) {
          const rows = wordsBefore(line, width);
          expect(wrapWords(line, width), JSON.stringify([line, width])).toEqual(rows);
          expect(wrapWords(line, width), "a second time, kept").toEqual(rows);
        }
      }
    },
    60_000,
  );
});

const plan = (detail: string, columns = 110, command = "write index.html", kind = "file_edit") =>
  planApprovalCard({
    request: { command, detail, kind, allowedDecisions: ["once", "session", "deny"] },
    columns,
    rows: 40,
    headline: { full: "a file edit — review the diff before it lands", short: "Approval required" },
    metaLines: 0,
    meta: [],
    pills: [" esc deny ", " once ", " allow edits "],
    gloss: { text: "once: run it just this time", notice: false },
    footer: { full: "↑/↓ select · ⏎ once", tight: "⏎ once" },
    viewKey: true,
    previewLines: 6,
  });
const changed = (text: string): string =>
  `@@ -0,0 +1 @@\n${text
    .split("\n")
    .map((line) => `+${line}`)
    .join("\n")}`;
const fastestOf = (times: number, work: () => unknown): number =>
  Math.min(
    ...Array.from({ length: times }, () => {
      const from = performance.now();
      work();
      return performance.now() - from;
    }),
  );
const code = (rows: number): string =>
  Array.from(
    { length: rows },
    (_, i) => `const value${i} = compute(${i}); // the quick brown fox`,
  ).join("\n");

describe("a redraw does not lay a long text out again", () => {
  // One redraw took 500 ms for a page of 16 KB. The bounds leave room for a busy machine.
  it.each([
    ["a page of long lines", changed(code(400).replace(/\n(?=.*[1-9] = )/gu, " "))],
    ["a file of 20,000 lines", changed(code(20_000))],
    ["one line of 1 MB", changed("function f(a,b){return a+b};".repeat(36_000))],
    ["one line of 200 KB with wide letters", changed("世界你好 hello — ünï ".repeat(10_000))],
  ])("%s", (_name, detail) => {
    plan(detail);
    expect(fastestOf(5, () => plan(detail))).toBeLessThan(60);
  });

  it("a command of 20,000 lines", () => {
    const command = code(20_000);
    plan("", 110, command, "shell");
    expect(fastestOf(5, () => plan("", 110, command, "shell"))).toBeLessThan(60);
  });

  it("gives the same rows when the store had to be emptied in between", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `${i} ${"some words ".repeat(9000)}`);
    const first = wrapWords(lines[0]!, 50);
    for (const line of lines) wrapWords(line, 50);
    expect(wrapWords(lines[0]!, 50)).toEqual(first);
    releaseApprovalRows();
    expect(wrapWords(lines[0]!, 50)).toEqual(first);
  });
});
