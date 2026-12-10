import { describe, expect, it } from "vitest";
import { scanContent, sha256Hex } from "./benchmark-name-lint.test-support.js";

// Names outside string literals (comments, identifiers, unquoted keys) are scanned, and a regex literal does not hide the
// rest of its line. Names are invented.

const hard = new Set([sha256Hex("mirabel"), sha256Hex("zorvex quillan")]);
const soft = new Set<string>();
const scan = (source: string): number => scanContent(source, hard, soft).hard;

describe("speaker-name lint outside string literals", () => {
  it("scans line comments", () => {
    expect(scan("// Mirabel asks about the trip\nconst a = 1;")).toBeGreaterThan(0);
  });

  it("scans block comments", () => {
    expect(scan("/* Mirabel asks\n about the trip */\nconst a = 1;")).toBeGreaterThan(0);
  });

  it("decodes JSON escapes in a comment that quotes a fixture line", () => {
    expect(scan('// {"text":"Q:\\nMirabel"}\nconst a = 1;')).toBe(1);
    expect(scan('// e.g. {"text":"Q: where?\\nMirabel: hi"}\nconst a = 1;')).toBe(1);
    expect(scan('/* {"text":"Q:\\tZorvex\\u0020Quillan"} */\nconst a = 1;')).toBe(1);
  });

  it("scans unquoted object keys and identifiers", () => {
    expect(scan('const fixtures = { Mirabel: ["went to the market"] };')).toBeGreaterThan(0);
  });

  it("splits camelCase and snake_case identifiers into words", () => {
    expect(scan("const mirabelAsks = 1;")).toBeGreaterThan(0);
    expect(scan("const ask_mirabel_now = 1;")).toBeGreaterThan(0);
    expect(scan("const zorvexQuillanPlan = 1;")).toBeGreaterThan(0);
  });

  it("does not let a regex literal's // start a comment", () => {
    expect(scan('expect(url).toMatch(/https?:\\/\\//); const s = "Mirabel: hi";')).toBe(1);
    expect(scan('const re = /a\\/\\/b/u; const s = "Mirabel: hi";')).toBe(1);
  });

  it("does not match unrelated code", () => {
    expect(scan("const marketPlan = 1; // plan the trip")).toBe(0);
  });
});
