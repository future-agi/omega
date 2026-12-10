import { describe, expect, it } from "vitest";
import { scanContent, sha256Hex, sourceUnits } from "./benchmark-name-lint.test-support.js";

// Unicode escapes inside identifiers and unquoted keys are decoded before the identifier is split into words, so an
// escaped spelling of a name reads as the name. Names are invented.

const hard = new Set([sha256Hex("mirabel"), sha256Hex("zorvex quillan")]);
const soft = new Set<string>();
const scan = (source: string): number => scanContent(source, hard, soft).hard;

describe("speaker-name lint on escaped identifiers", () => {
  it("decodes a \\uXXXX escape in an identifier", () => {
    expect(scan('const \\u004dirabel = { said: "went to the market" };')).toBe(1);
  });

  it("decodes a \\uXXXX escape in an unquoted key", () => {
    expect(scan('const fixtures = { \\u004dirabel: ["went to the market"] };')).toBe(1);
  });

  it("decodes a \\u{...} escape and splits the decoded identifier at camelCase", () => {
    expect(scan("const \\u{4d}irabel = 1;")).toBe(1);
    expect(scan("const zorvex\\u0051uillan = 1;")).toBe(1);
    expect(sourceUnits("const mira\\u{62}elAsks = 1;").identifiers).toContainEqual(["const", "mirabel", "Asks"]);
  });

  it("decodes a \\u{...} escape whose code point has leading zeros", () => {
    expect(scan("const \\u{0000004D}irabel = 1;")).toBe(1);
    expect(scan("const a = '\\u{0000000000004d}irabel';")).toBe(1);
    expect(scan("expect(text).toMatch(/\\u{0000004D}irabel/u);")).toBe(1);
  });

  it("leaves a backslash that starts no unicode escape as punctuation", () => {
    expect(sourceUnits("const a = b \\ c;").identifiers).toEqual([["const", "a"], ["b"], ["c"]]);
  });
});
