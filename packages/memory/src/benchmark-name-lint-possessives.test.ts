import { describe, expect, it } from "vitest";
import { scanContent, sha256Hex } from "./benchmark-name-lint.test-support.js";

// A name joined to a possessive or a hyphenated suffix still yields the bare name. Names are invented.

const hard = new Set([sha256Hex("mirabel"), sha256Hex("zorvex quillan")]);
const soft = new Set<string>();
const scan = (source: string): number => scanContent(source, hard, soft).hard;

describe("speaker-name lint possessives and joins", () => {
  it("matches a name followed by an ASCII possessive", () => {
    expect(scan('const a = "Mirabel\'s sister moved to Lisbon.";')).toBeGreaterThan(0);
    expect(scan("const b = 'Mirabel\\'s sister moved to Lisbon.';")).toBeGreaterThan(0);
  });

  it("matches a name followed by a typographic possessive", () => {
    expect(scan('const c = "Mirabel\u2019s sister moved to Lisbon.";')).toBeGreaterThan(0);
  });

  it("matches a two-word name ending in a possessive", () => {
    expect(scan('const d = "Zorvex Quillan\'s plan";')).toBeGreaterThan(0);
  });

  it("matches a name with a hyphenated suffix", () => {
    expect(scan('const e = "a Mirabel-led trip";')).toBeGreaterThan(0);
  });

  it("does not match unrelated text", () => {
    expect(scan('const f = "the market\'s sister-in-law";')).toBe(0);
  });
});
