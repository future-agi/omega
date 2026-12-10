import { describe, expect, it } from "vitest";
import { applyFileEdits } from "./file-edit-apply.js";
import { readFileTextShape, restoreFileTextShape, detectBinaryBytes, detectBinaryText } from "./file-text-shape.js";

function ok(outcome: ReturnType<typeof applyFileEdits>): { updated: string; applied: readonly { strictness: string; replacements: number }[] } {
  if (!outcome.ok) throw new Error(`expected success, got: ${outcome.error}`);
  return outcome;
}

function err(outcome: ReturnType<typeof applyFileEdits>): string {
  if (outcome.ok) throw new Error("expected failure");
  return outcome.error;
}

describe("file text shape", () => {
  it("round-trips a CRLF file byte-for-byte when nothing changes", () => {
    const raw = "alpha\r\nbeta\r\ngamma\r\n";
    const shape = readFileTextShape(raw);
    expect(shape.lineEnding).toBe("\r\n");
    expect(shape.body).toBe("alpha\nbeta\ngamma\n");
    expect(restoreFileTextShape(shape, shape.body)).toBe(raw);
  });

  it("keeps a BOM and does not mistake a mostly-LF file for CRLF", () => {
    const raw = "\u{FEFF}a\nb\r\nc\nd\ne\n";
    const shape = readFileTextShape(raw);
    expect(shape.bom).toBe("\u{FEFF}");
    expect(shape.lineEnding).toBe("\n");
    expect(restoreFileTextShape(shape, shape.body)).toBe("\u{FEFF}a\nb\nc\nd\ne\n");
  });

  it("names a binary format from real bytes and refuses NUL text", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    expect(detectBinaryBytes(png)?.format).toBe("PNG image");
    expect(detectBinaryBytes(new TextEncoder().encode("plain text\n"))).toBeUndefined();
    expect(detectBinaryText("ab\u{0}cd")?.format).toBe("binary data");
    expect(detectBinaryText("plain text\n")).toBeUndefined();
  });
});

describe("applyFileEdits — the CRLF defect", () => {
  it("edits a CRLF file with an LF pattern and writes CRLF back", () => {
    const raw = "alpha\r\nbeta\r\ngamma\r\n";
    const outcome = ok(applyFileEdits(raw, [{ oldString: "alpha\nbeta", newString: "ALPHA\nBETA" }]));
    expect(outcome.updated).toBe("ALPHA\r\nBETA\r\ngamma\r\n");
    expect(outcome.applied[0]?.strictness).toBe("exact");
  });

  it("edits a BOM file without eating or duplicating the BOM", () => {
    const raw = "\u{FEFF}const x = 1;\n";
    const outcome = ok(applyFileEdits(raw, [{ oldString: "const x = 1;", newString: "const x = 2;" }]));
    expect(outcome.updated).toBe("\u{FEFF}const x = 2;\n");
  });
});

describe("applyFileEdits — graduated matching", () => {
  it("matches through drifted trailing whitespace", () => {
    const raw = "function f() {   \n  return 1;\n}\n";
    const outcome = ok(applyFileEdits(raw, [{ oldString: "function f() {\n  return 1;", newString: "function f() {\n  return 2;" }]));
    expect(outcome.updated).toContain("return 2;");
    expect(outcome.applied[0]?.strictness).toBe("trailing-whitespace");
  });

  it("matches a block the model wrote flush-left AND re-anchors it to the file's indent", () => {
    const raw = "class A {\n    foo();\n    bar();\n}\n";
    // The model dropped the indentation, which is the single most common patch drift.
    const outcome = ok(applyFileEdits(raw, [{ oldString: "foo();\nbar();", newString: "foo2();\nbar2();" }]));
    expect(outcome.applied[0]?.strictness).toBe("indentation");
    // The file's own 4-space indent survives; the replacement is not flattened to column 0.
    expect(outcome.updated).toBe("class A {\n    foo2();\n    bar2();\n}\n");
  });

  it("matches through curly quotes and en dashes folded to ASCII", () => {
    const raw = "const title = \u{201C}hello\u{2013}world\u{201D};\n";
    const outcome = ok(applyFileEdits(raw, [{ oldString: 'const title = "hello-world";', newString: "const title = null;" }]));
    expect(outcome.applied[0]?.strictness).toBe("unicode-punctuation");
    expect(outcome.updated).toBe("const title = null;\n");
  });

  it("prefers an exact match over any looser one", () => {
    const raw = "  keep = 1;\nkeep = 1;\n";
    const outcome = ok(applyFileEdits(raw, [{ oldString: "\nkeep = 1;", newString: "\nkeep = 2;" }]));
    expect(outcome.applied[0]?.strictness).toBe("exact");
    expect(outcome.updated).toBe("  keep = 1;\nkeep = 2;\n");
  });
});

describe("applyFileEdits — errors a model can act on", () => {
  it("names the line numbers when the pattern is ambiguous", () => {
    const raw = "x = 1;\ny = 0;\nx = 1;\n";
    const message = err(applyFileEdits(raw, [{ oldString: "x = 1;", newString: "x = 9;" }]));
    expect(message).toContain("matches 2 times");
    expect(message).toContain("lines 1, 3");
    expect(message).toContain("replaceAll:true");
  });

  it("points at the closest line when nothing matched", () => {
    const raw = "const alpha = compute(1, 2);\nconst beta = 3;\n";
    const message = err(applyFileEdits(raw, [{ oldString: "const alpha = compute(1,2);", newString: "x" }]));
    expect(message).toContain("Closest text in the file is line 1");
    expect(message).toContain("compute(1, 2)");
  });

  it("refuses a no-op edit instead of reporting a successful non-change", () => {
    expect(err(applyFileEdits("a\n", [{ oldString: "a", newString: "a" }]))).toContain("identical");
  });
});

describe("applyFileEdits — multi-edit is all-or-nothing", () => {
  it("applies several hunks against the original in one pass", () => {
    const raw = "one\ntwo\nthree\nfour\n";
    const outcome = ok(applyFileEdits(raw, [
      { oldString: "one", newString: "1" },
      { oldString: "three", newString: "3" }
    ]));
    expect(outcome.updated).toBe("1\ntwo\n3\nfour\n");
    expect(outcome.applied).toHaveLength(2);
  });

  it("applies NOTHING when a later hunk fails, so the file is never half-edited", () => {
    const raw = "one\ntwo\n";
    const outcome = applyFileEdits(raw, [
      { oldString: "one", newString: "1" },
      { oldString: "absent", newString: "x" }
    ]);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.editIndex).toBe(1);
  });

  it("rejects two hunks that overlap rather than silently corrupting the region", () => {
    const raw = "alpha beta gamma\n";
    const message = err(applyFileEdits(raw, [
      { oldString: "alpha beta", newString: "A" },
      { oldString: "beta gamma", newString: "B" }
    ]));
    expect(message).toContain("overlap");
  });

  it("replaceAll reports every replacement and leaves other text alone", () => {
    const outcome = ok(applyFileEdits("a\nb\na\n", [{ oldString: "a", newString: "z", replaceAll: true }]));
    expect(outcome.updated).toBe("z\nb\nz\n");
    expect(outcome.applied[0]?.replacements).toBe(2);
  });
});
