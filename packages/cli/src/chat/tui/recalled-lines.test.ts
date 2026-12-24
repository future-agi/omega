import { describe, expect, it } from "vitest";
import type { CollapsedPaste } from "./paste-collapse.js";
import { rememberLine } from "./recalled-lines.js";

const paste = (payload: string): CollapsedPaste[] => [{ placeholder: "[paste]", payload }];

describe("rememberLine", () => {
  it("keeps the newest lines only, and the same list when the newest is repeated", () => {
    const lines = ["a", "b"];
    expect(rememberLine(lines, new Map(), "c", [], 2)).toEqual(["b", "c"]);
    expect(rememberLine(lines, new Map(), "b", [], 2)).toBe(lines);
  });

  it("keeps each paste with its own line when older lines drop off", () => {
    const held = new Map<number, readonly CollapsedPaste[]>();
    let lines: readonly string[] = ["old 1", "old 2"];
    lines = rememberLine(lines, held, "x [paste]", paste("one"), 3);
    lines = rememberLine(lines, held, "x [paste]", paste("two"), 3);
    expect(lines).toEqual(["old 2", "x [paste]", "x [paste]"]);
    expect([...held]).toEqual([
      [1, paste("one")],
      [2, paste("two")],
    ]);
    lines = rememberLine(lines, held, "y", [], 3);
    lines = rememberLine(lines, held, "z", [], 3);
    expect(lines).toEqual(["x [paste]", "y", "z"]);
    expect([...held]).toEqual([[0, paste("two")]]);
  });

  it("writes an old paste out in its line when too many lines hold one", () => {
    const held = new Map<number, readonly CollapsedPaste[]>();
    let lines: readonly string[] = [];
    const token = "[pasted 9 lines — sent in full]";
    for (let n = 0; n < 65; n += 1) {
      const pasted = [{ placeholder: token, payload: `text ${n}` }];
      lines = rememberLine(lines, held, `${n} ${token}`, pasted);
    }
    expect(lines[0]).toBe("0 text 0");
    expect(lines[1]).toBe(`1 ${token}`);
    expect(held.size).toBe(64);
  });
});
