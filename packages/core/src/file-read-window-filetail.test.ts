import { describe, expect, it } from "vitest";
import {
  FILE_READ_HARD_CHAR_CAP,
  windowFileContent,
  type FileReadWindow,
  type FileReadWindowRequest
} from "./file-read-window.js";

// Structural additions keep the RED file type-compatible with BASE: failures must be missing
// content/continuation, not an import or excess-property error before the assertions can run.
type CharacterRequest = FileReadWindowRequest & { readonly charOffset: number };
type CharacterWindow = FileReadWindow & { readonly nextCharOffset?: number };
const read = (content: string, request: CharacterRequest): CharacterWindow => windowFileContent(content, request);

describe("OA-DEFAULTS-002 — within-line file_read continuation", () => {
  it("reaches the last JSON field beyond the hard character cap without skipping its only line", () => {
    const source = JSON.stringify({ padding: "x".repeat(150_000), last: "synthetic-tail-marker" });
    const first = read(source, { maxChars: 5_000_000, charOffset: 0 });
    expect(first.text).toHaveLength(FILE_READ_HARD_CHAR_CAP);
    expect(first.text).not.toContain("synthetic-tail-marker");
    expect(first.nextOffset).toBe(1);
    expect(first.nextCharOffset).toBe(FILE_READ_HARD_CHAR_CAP);
    expect(first.notice).toContain("file_read");
    expect(first.notice).not.toMatch(/shell|sed/u);

    const last = read(source, { offset: 1, charOffset: first.nextCharOffset!, maxChars: 40_000 });
    expect(last.truncated).toBe(false);
    expect(last.nextOffset).toBeUndefined();
    expect(last.nextCharOffset).toBeUndefined();
    expect(first.text + last.text).toBe(source);
    expect(JSON.parse(first.text + last.text).last).toBe("synthetic-tail-marker");
  });

  it("finishes a long middle line before moving to the next line and resets the character cursor", () => {
    const longLine = `${"a".repeat(12)}TAIL`;
    const source = `head\n${longLine}\nend\n`;
    const head = read(source, { maxChars: 5, limit: 1, charOffset: 0 });
    expect(head).toMatchObject({ text: "head", nextOffset: 2, nextCharOffset: 0 });
    const fragments: string[] = [];
    for (const charOffset of [0, 5, 10, 15]) {
      const page = read(source, { maxChars: 5, limit: 1, offset: 2, charOffset });
      fragments.push(page.text);
      expect(page.startLine).toBe(2);
      expect(page.endLine).toBe(2);
      expect(page.nextOffset).toBe(charOffset === 15 ? 3 : 2);
      expect(page.nextCharOffset).toBe(charOffset === 15 ? 0 : charOffset + 5);
    }
    expect(fragments.join("")).toBe(longLine);
    expect(read(source, { maxChars: 5, offset: 3, charOffset: 0 })).toMatchObject({ text: "end\n", truncated: false });
  });

  it.each([1, 2, 7])("preserves numbered Unicode and CRLF with a %i-character window", (maxChars) => {
    const source = "A\u{1f680}é\r\n";
    const expected = `1: ${source}`;
    let charOffset = 0;
    let complete = false;
    const fragments: string[] = [];
    for (let attempt = 0; attempt <= expected.length; attempt += 1) {
      const page = read(source, { maxChars, lineNumbers: true, offset: 1, charOffset });
      expect(page.text.length).toBeLessThanOrEqual(maxChars);
      fragments.push(page.text);
      if (!page.truncated) { complete = true; break; }
      expect(page.nextOffset).toBe(1);
      expect(page.nextCharOffset).toBe(charOffset + page.text.length);
      charOffset = page.nextCharOffset!;
    }
    expect(complete).toBe(true);
    expect(fragments.join("")).toBe(expected);
  });

  it("continues a final newline rather than exceeding the hard character cap", () => {
    const source = `${"x".repeat(FILE_READ_HARD_CHAR_CAP)}\n`;
    const first = read(source, { maxChars: FILE_READ_HARD_CHAR_CAP, charOffset: 0 });
    expect(first.text).toHaveLength(FILE_READ_HARD_CHAR_CAP);
    expect(first).toMatchObject({ truncated: true, nextOffset: 1, nextCharOffset: FILE_READ_HARD_CHAR_CAP });
    const last = read(source, { maxChars: 1, offset: 1, charOffset: FILE_READ_HARD_CHAR_CAP });
    expect(last).toMatchObject({ text: "\n", truncated: false });
    expect(first.text + last.text).toBe(source);
  });

  it("keeps ordinary line-aligned paging and whole-file shapes intact", () => {
    const source = "alpha\nbeta\ngamma\n";
    expect(read(source, { maxChars: 16, lineNumbers: true, charOffset: 0 })).toMatchObject({
      text: "1: alpha\n2: beta", startLine: 1, endLine: 2, totalLines: 3,
      truncated: true, nextOffset: 3, nextCharOffset: 0,
      notice: expect.stringContaining("Use offset=3 to continue.")
    });
    expect(read(source, { maxChars: 1_000, charOffset: 0 })).toEqual(windowFileContent(source, { maxChars: 1_000 }));
    expect(read("", { maxChars: 1, charOffset: 0 })).toEqual({ text: "", startLine: 1, endLine: 0, totalLines: 0, truncated: false });
    expect(read(source, { maxChars: 1, offset: 99, charOffset: 0 }).notice).toContain("past the end of the file");
  });

  it("reports a character cursor past the selected line without silently skipping it", () => {
    const page = read("short\nnext", { maxChars: 10, offset: 1, charOffset: 99 });
    expect(page.text).toBe("");
    expect(page.notice).toContain("charOffset 99 is past the end of line 1");
    expect(page.nextOffset).toBeUndefined();
  });

  it("preserves the existing document-adapter hint when character paging is not enabled", () => {
    const page = windowFileContent(`${"x".repeat(500)}\nnext`, { maxChars: 100, oversizedLineHint: "Use a larger maxChars." });
    expect(page).toMatchObject({ text: "x".repeat(100), truncated: true, nextOffset: 2 });
    expect(page.notice).toBe("Line 1 is 500 characters — larger than the 100-character window, so it was cut. Use a larger maxChars.");
  });
});
