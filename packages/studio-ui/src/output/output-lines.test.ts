import { STUDIO_OUTPUT_LIMITS } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import {
  clock,
  gapWords,
  MAX_OUTPUT_LINES,
  outputRow,
  outputText,
  rowsWhile,
  rowsWith,
  withRows,
  type OutputRow,
} from "./output-lines.js";

const line = (id: number, runs: readonly string[] = [], text = `line ${id}`): OutputRow => ({
  kind: "line",
  id,
  at: "2026-12-25T10:00:00.000Z",
  problem: false,
  text,
  cut: false,
  runs,
});
const gap = (id: number, lines: number): OutputRow => ({
  kind: "gap",
  id,
  at: "2026-12-25T10:00:00.000Z",
  lines,
});

describe("the rows of the program output", () => {
  it("are read from the frames, and nothing else is", () => {
    expect(
      outputRow(
        "7",
        "studio.output",
        JSON.stringify({
          kind: "studio.output",
          at: "t",
          stream: "stderr",
          text: "no",
          cut: true,
          generation: 1,
          runs: ["r"],
        }),
      ),
    ).toEqual({ kind: "line", id: 7, at: "t", problem: true, text: "no", cut: true, runs: ["r"] });
    expect(
      outputRow(
        "9",
        "studio.output.dropped",
        JSON.stringify({ kind: "studio.output.dropped", at: "t", lines: 2 }),
      ),
    ).toEqual({ kind: "gap", id: 9, at: "t", lines: 2 });
    expect(outputRow(undefined, "studio.replayed", "{}")).toBeUndefined();
  });

  it("are as many as Studio keeps; what the page lets go is counted with what was missing already", () => {
    expect(MAX_OUTPUT_LINES).toBe(STUDIO_OUTPUT_LIMITS.lines);
    const rows = withRows(
      [gap(10, 10)],
      Array.from({ length: MAX_OUTPUT_LINES + 3 }, (_, index) => line(11 + index)),
    );
    expect(rows).toHaveLength(MAX_OUTPUT_LINES + 1);
    expect(rows.slice(0, 2)).toEqual([gap(13, 13), line(14)]);
    expect(withRows(rows, [line(5_000)])[0]).toEqual(gap(14, 14));
  });

  it("start over when Studio was started again", () => {
    expect(withRows([line(8), line(9)], [line(1), line(2)])).toEqual([line(1), line(2)]);
  });

  it("of one turn are those that came while it ran, with the gaps between them", () => {
    const rows = [
      gap(1, 1),
      line(2),
      line(3, ["a"]),
      line(4, ["a", "b"]),
      gap(6, 2),
      line(7, ["b"]),
      line(8, ["a"]),
      line(9, ["b"]),
      gap(12, 3),
    ];
    expect(rowsWhile(rows, "a")).toEqual([
      line(3, ["a"]),
      line(4, ["a", "b"]),
      gap(6, 2),
      line(8, ["a"]),
    ]);
    expect(rowsWhile(rows, "other")).toEqual([]);
    expect(rowsWhile(rows, undefined)).toEqual([]);
  });

  it("are found by their words, in any case", () => {
    expect(rowsWith([gap(1, 1), line(2, [], "Shelf is EMPTY"), line(3)], " empty ")).toEqual([
      line(2, [], "Shelf is EMPTY"),
    ]);
    expect(rowsWith([gap(1, 1), line(3)], " ")).toHaveLength(2);
  });

  it("say their time and what is missing, on the page and in the saved file", () => {
    expect(clock("2026-12-25T10:00:07.042Z")).toMatch(/^\d{2}:\d{2}:07\.042$/u);
    expect(clock("nonsense")).toBe("");
    expect([gapWords(1), gapWords(12_345)]).toEqual([
      "1 line is missing here.",
      "12,345 lines are missing here: Studio keeps the newest ones only.",
    ]);
    expect(outputText([{ ...line(2), problem: true, cut: true } as OutputRow, gap(4, 1)])).toBe(
      "2026-12-25T10:00:00.000Z err line 2 (cut)\n(1 line is missing here.)\n",
    );
  });
});
