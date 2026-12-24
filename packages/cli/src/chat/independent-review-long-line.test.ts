import { describe, expect, it } from "vitest";
import { hasUnclearBlocking, parseIndependentReviewText } from "./independent-review-parse.js";

const LINES: Readonly<Record<string, (blanks: string) => string>> = {
  "a summary": (blanks) => `summary:${blanks}a\u2028b`,
  "a summary in markup": (blanks) => `summary:${"*".repeat(blanks.length)}a\u2028b`,
  "a list item": (blanks) => `- ${blanks}a\u2028b`,
  "a row of bars": (blanks) => `x ${"|".repeat(blanks.length)} high`,
  "a row of brackets": (blanks) => `x ${"(".repeat(blanks.length)} critical`,
  "a finding": (blanks) => `[high]${blanks}a\u2028b`,
};

describe("a long line in a reviewer's answer", () => {
  it.each(Object.entries(LINES))("%s is read in time with its length", (_name, line) => {
    const milliseconds = (length: number): number => {
      const text = line(" ".repeat(length));
      const times = Array.from({ length: 3 }, () => {
        const started = performance.now();
        parseIndependentReviewText(text);
        hasUnclearBlocking(text);
        return performance.now() - started;
      });
      return Math.min(...times);
    };
    expect(milliseconds(32_768)).toBeLessThan(milliseconds(4_096) * 20 + 20);
  });

  it("still finds a severity behind more than one opening mark", () => {
    expect(hasUnclearBlocking("| ( [high]")).toBe(true);
    expect(hasUnclearBlocking("x [(high)] y")).toBe(true);
    expect(hasUnclearBlocking("x ( high y")).toBe(false);
  });

  it("keeps what it read before", () => {
    expect(parseIndependentReviewText("**Summary:** fine\n- [ ] [high]   - bad a.ts:3")).toEqual({
      summary: "fine",
      findings: [{ severity: "blocking", summary: "bad a.ts:3", file: "a.ts", line: 3 }],
    });
    expect(parseIndependentReviewText("summary: **")).toEqual({ summary: "*", findings: [] });
    expect(parseIndependentReviewText("summary:")).toEqual({ findings: [] });
  });
});
