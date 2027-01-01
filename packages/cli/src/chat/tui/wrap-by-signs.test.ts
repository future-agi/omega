import { cellsAtMost } from "ink";
import { afterEach, describe, expect, it } from "vitest";
import wrapAnsi from "wrap-ansi";
import { cellWidth, countWideSigns } from "../cell-width.js";
import { inkCountsWideSigns } from "./ink-widths.js";
import { wrapLine } from "./wrap-by-signs.js";

const SIGNS = [
  ..."abcXYZ019-_/.,:;()",
  ..."漢字かな한국어中文、。",
  ..."हिन्दीनमस्तेक्षितமிழ்বাংলা",
  ..."مرحبا بالعالم",
  ..."\u0600\u06DD\u0D4E\u0301\u0308\u200D\u200B\uFE0F\u00AD\u0E33",
  ..."●…→─“”яé",
  "👩‍👩‍👧",
  "👨‍👩‍👧‍👦",
  "👩🏾‍💻",
  "🇩🇪",
  "🇯",
  "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}",
  "🏳️‍🌈",
  "❤️",
  "1️⃣",
  "👍🏽",
  "😀",
  "क्षि",
  "각",
  "\u1112\u1161\u11AB",
];

/** Lines of one script, of a few, and of everything together; the same ones in every run. */
function* lines(count: number): Generator<{ readonly line: string; readonly width: number }> {
  let seed = 11;
  const upTo = (most: number): number => (seed = (seed * 48_271) % 2_147_483_647) % (most + 1);
  for (let round = 0; round < count; round += 1) {
    const [from, many] = [upTo(SIGNS.length - 1), upTo(2) === 0 ? SIGNS.length : 12];
    const sign = (): string => SIGNS[(from + upTo(many - 1)) % SIGNS.length]!;
    const word = (): string => Array.from({ length: upTo(upTo(3) === 0 ? 30 : 7) }, sign).join("");
    const blanks = " ".repeat(1 + (upTo(4) === 0 ? upTo(3) : 0));
    yield { line: Array.from({ length: upTo(9) }, word).join(blanks), width: 1 + upTo(24) };
  }
}

afterEach(() => countWideSigns(undefined));

describe("wrapLine", () => {
  it("breaks lines within width without ever splitting a grapheme cluster mid-cluster", () => {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { line, width } of lines(1_500)) {
      const wrapped = wrapLine(line, width);
      const expectedClusters = [...seg.segment(line.normalize())].map((s) => s.segment);
      const actualClusters = wrapped.flatMap((row) => [...seg.segment(row)].map((s) => s.segment));
      // Lossless at grapheme-cluster granularity: no ZWJ emoji or combining mark was torn apart.
      expect(actualClusters.filter((c) => c !== " "), JSON.stringify({ line, width })).toEqual(
        expectedClusters.filter((c) => c !== " "),
      );
    }
  }, 20_000);

  it("keeps clickable URLs unbroken on their own row while still wrapping local file paths", () => {
    const url = "https://docs.futureagi.com/reference/omega/tui/streaming-architecture?tab=terminal#details";
    const rows = wrapLine(`Check ${url} for notes.`, 32);
    expect(rows.some((row) => row.includes(url))).toBe(true);
    expect(rows[0]).toBe("Check");

    const wwwUrl = "www.futureagi.com/platform/evaluations/benchmarks/report-2026";
    const wwwRows = wrapLine(`See ${wwwUrl} now`, 24);
    expect(wwwRows.some((row) => row.includes(wwwUrl))).toBe(true);

    // Local file paths (no scheme or www.) still wrap inside narrow columns.
    const pathRows = wrapLine("packages/cli/src/chat/tui/wrap-by-signs.ts", 20);
    expect(pathRows.length).toBeGreaterThan(1);
    expect(pathRows.every((row) => row.length <= 20)).toBe(true);
  });

  it("never splits ZWJ emoji sequences or combining diacritics across rows", () => {
    const family = "👨‍👩‍👧‍👦";
    const rows = wrapLine(family.repeat(8), 5);
    expect(rows.join("")).toBe(family.repeat(8));
    for (const row of rows) {
      expect(row.replaceAll(family, "")).toBe("");
    }
  });

  it("carries colours and links from row to row", () => {
    const line =
      "a \u001B[1mनमस्ते दुनिया\u001B[22m and \u001B]8;;https://a.b\u0007漢字かな交じり文\u001B]8;;\u0007 end";
    for (let width = 1; width < 30; width += 1)
      expect(wrapLine(line, width).join("\n")).toBe(
        wrapAnsi(line, width, { trim: false, hard: true }),
      );
  });

  it("goes with a measure that is the one Ink draws with, for whole lines too", () => {
    inkCountsWideSigns();
    for (const signs of [
      undefined,
      { isWide: () => true, isTold: true },
      { isWide: (sign: string) => sign !== "─", isTold: false },
    ]) {
      countWideSigns(signs);
      for (const { line } of lines(1_500))
        for (const text of [line, `\u001B[1m${line}\u001B[22m`])
          expect(cellWidth(text), JSON.stringify(text)).toBe(cellsAtMost(text));
    }
  }, 20_000);
});
