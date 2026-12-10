import { describe, expect, it } from "vitest";
import { checkFile, scanContent, sha256Hex, stringLiterals } from "./benchmark-name-lint.test-support.js";

// Backslash escapes are decoded before tokenising, so a name after an escape is still its own word. Names are invented.

const hard = new Set([sha256Hex("mirabel")]);
const soft = new Set<string>();
const scan = (source: string): number => scanContent(source, hard, soft).hard;

describe("speaker-name lint escape decoding", () => {
  it("decodes a newline escape so a name after it is a word", () => {
    expect(scan('const transcript = "Q: where?\\nMirabel: I went to the market.";')).toBe(1);
  });

  it("decodes tab and carriage-return escapes", () => {
    expect(scan('const a = "Q:\\tMirabel";')).toBe(1);
    expect(scan('const b = "Q:\\rMirabel";')).toBe(1);
  });

  it("decodes unicode and hex escapes that spell the name", () => {
    expect(scan('const c = "\\u004dirabel";')).toBe(1);
    expect(scan('const d = "\\u{4d}irabel";')).toBe(1);
    expect(scan('const e = "\\x4dirabel";')).toBe(1);
  });

  it("decodes escaped quotes and backslashes", () => {
    expect(stringLiterals('const f = "say \\"hi\\" \\\\ ok";')).toEqual(['say "hi" \\ ok']);
    expect(scan("const g = 'Q:\\'Mirabel\\'';")).toBe(1);
  });

  it("reports the file through checkFile", () => {
    const verdict = checkFile("packages/memory/src/x.test.ts", 'const t = "Q: where?\\nMirabel: hi";', hard, soft, new Map());
    expect(verdict.failure).toMatch(/x\.test\.ts: 1 denylisted/u);
  });
});
