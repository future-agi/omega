import { describe, expect, it } from "vitest";
import { scanContent, sha256Hex } from "./benchmark-name-lint.test-support.js";

// The body of a regex literal is scanned as one text unit: escapes, character classes and quantifiers separate words, so
// a name inside an assertion such as toMatch(/Name went/u) is read. Names are invented.

const hard = new Set([sha256Hex("mirabel"), sha256Hex("zorvex quillan")]);
const soft = new Set<string>();
const scan = (source: string): number => scanContent(source, hard, soft).hard;

describe("speaker-name lint inside regex literals", () => {
  it("scans a name in a toMatch regex body", () => {
    expect(scan("expect(attempt.answer).toMatch(/Mirabel went to the market/u);")).toBe(1);
  });

  it("treats escapes as separators inside a regex body", () => {
    expect(scan("expect(text).toMatch(/where\\?\\sMirabel\\b/u);")).toBe(1);
    expect(scan("expect(text).toMatch(/Zorvex\\sQuillan/u);")).toBe(1);
  });

  it("treats character classes and quantifiers as non-letters", () => {
    expect(scan("expect(text).toMatch(/[A-Z]+Mirabel{1,2}/u);")).toBe(1);
    expect(scan("expect(text).toMatch(/[Mirabel]{2,}/u);")).toBe(0);
    expect(scan("expect(text).toMatch(/[:,]\\s*Mirabel[.!]?/u);")).toBe(1);
    expect(scan("expect(text).toMatch(/Zorvex\\s+Quillan/iu);")).toBe(1);
  });

  it("reads a one-letter case class inside a word as that letter", () => {
    // [Mm] matches one letter in either case, the usual way to match a capitalised or lowercase name.
    expect(scan("expect(reply).toMatch(/[Mm]irabel went to the market/);")).toBe(1);
    expect(scan("expect(reply).toMatch(/[mM]irabel went/u);")).toBe(1);
    expect(scan("expect(text).toMatch(/[Zz]orvex [Qq]uillan/u);")).toBe(1);
    expect(scan("expect(text).toMatch(/[Mn]irabel/u);")).toBe(0);
  });

  it("reads a long line of unterminated regex starts in linear time", () => {
    // A quadratic rescan of the rest of the line from every slash takes seconds at this size; a linear scan takes milliseconds.
    for (const unit of ["/[", "/\\"]) {
      const started = performance.now();
      expect(scan(`x = ${unit.repeat(50_000)}\nconst s = "Mirabel: hi";`)).toBe(1);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it("does not match a regex body without the name", () => {
    expect(scan("expect(url).toMatch(/https?:\\/\\/market/u);")).toBe(0);
  });
});
