import { describe, expect, it, vi } from "vitest";
import * as editsApi from "./file-edit-apply.js";
import * as textApi from "./file-edit-text.js";
import type { CoreFileEditReview, FileEditRequest } from "./file-edit-apply.js";
import type { CoreReviewSource, CoreReviewSpan } from "./unified-diff.js";

function review(raw: string, edits: readonly FileEditRequest[]): CoreFileEditReview {
  const api = editsApi as typeof editsApi & { applyFileEditsForReview?: (raw: string, edits: readonly FileEditRequest[]) => CoreFileEditReview };
  expect(api.applyFileEditsForReview, "K1-CORE-EDIT-API").toBeTypeOf("function");
  return api.applyFileEditsForReview!(raw, edits);
}

function sources(result: CoreFileEditReview): readonly CoreReviewSource[] {
  return result.display.status === "unavailable" ? result.display.sources : result.display.document.sources;
}

function slice(result: CoreFileEditReview, span: CoreReviewSpan): string {
  const source = sources(result).find((s) => s.fieldId === span.fieldId)!;
  expect(source).toBeDefined();
  expect(Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end)).toBe(true);
  expect(span.start).toBeGreaterThanOrEqual(0);
  expect(span.end).toBeGreaterThanOrEqual(span.start);
  expect(span.end).toBeLessThanOrEqual(source.original.length);
  return source.original.slice(span.start, span.end);
}

describe("K1 Core file edit review", () => {
  it.each([
    ["alpha\r\nbeta\r\ngamma\r\n", [{ oldString: "beta\n", newString: "BETA\n" }]],
    ["﻿a\r\nb\n", [{ oldString: "a", newString: "A" }]],
    ["  old\n", [{ oldString: "old", newString: "new" }]],
    ["  old  \n", [{ oldString: "  old\n", newString: "  new\n" }]],
    ["    a\n    b\n", [{ oldString: "a\nb", newString: "x\ny" }]],
    ["  say(“x”)\n", [{ oldString: 'say("x")', newString: 'say("y")' }]],
    ["x x\n", [{ oldString: "x", newString: "Y", replaceAll: true }]],
    ["a\nb\nc\n", [{ oldString: "c", newString: "CC" }, { oldString: "a", newString: "AAA" }]],
    ["a\n", []], ["a\n", [{ oldString: "", newString: "x" }]],
    ["a\n", [{ oldString: "a", newString: "a" }]],
    ["alpha\n", [{ oldString: "alphx", newString: "beta" }]],
    ["x x\n", [{ oldString: "x", newString: "y" }]],
    ["abc\n", [{ oldString: "ab", newString: "x" }, { oldString: "bc", newString: "y" }]],
    ["a\u0000b", [{ oldString: "a", newString: "b" }]],
    ["\uD800", [{ oldString: "a", newString: "b" }]]
  ] as const)("E01: outcome shape and bytes equal the legacy planner (%j)", (raw, edits) => {
    const prior = editsApi.applyFileEdits(raw, edits);
    const result = review(raw, edits);
    expect(result.outcome).toEqual(prior);
    expect(Buffer.from(JSON.stringify(result.outcome))).toEqual(Buffer.from(JSON.stringify(prior)));
    expect(editsApi.applyFileEdits(raw, edits)).toEqual(prior);
    expect(sources(result).some((s) => s.role === "before" && s.original === raw)).toBe(true);
    for (const edit of edits) {
      expect(sources(result).some((s) => s.role === "edit-old" && s.original === edit.oldString)).toBe(true);
      expect(sources(result).some((s) => s.role === "edit-new" && s.original === edit.newString)).toBe(true);
    }
  });

  it("E02: maps unsorted multi-edit replacements into original and final offsets", () => {
    const raw = "﻿a\r\nb\nc\r\n";
    const result = review(raw, [{ oldString: "c", newString: "CC" }, { oldString: "a", newString: "AAA" }]);
    expect(result.display.status).toBe("complete");
    expect(result.replacements.map((r) => [r.editIndex, slice(result, r.before), slice(result, r.after), slice(result, r.input), r.strictness]))
      .toEqual([[1, "a", "AAA", "AAA", "exact"], [0, "c", "CC", "CC", "exact"]]);
    const after = sources(result).find((s) => s.role === "after")!;
    expect(after.original).toBe("﻿AAA\r\nb\nCC\r\n");
    expect(after.derivedFrom).toBeDefined();
    expect(after.derivedFrom!.map((span) => slice(result, span))).toContain("﻿");
    for (const replacement of result.replacements) {
      expect(after.derivedFrom).toContainEqual(replacement.before);
      expect(after.derivedFrom).toContainEqual(replacement.input);
    }
  });

  it("E03: keeps full input leaves when indentation, BOM and CRLF are transformed", () => {
    const raw = "    a\r\n    b\r\n";
    const edit = { oldString: "a\nb", newString: "﻿x\ny" };
    const result = review(raw, [edit]);
    expect(result.display.status).toBe("complete");
    const replacement = result.replacements[0]!;
    expect(replacement.strictness).toBe("indentation");
    expect(slice(result, replacement.before)).toBe("    a\r\n    b");
    expect(slice(result, replacement.after)).toBe("    x\r\n    y");
    expect(slice(result, replacement.input)).toBe(edit.newString);
    if (result.display.status === "unavailable") throw new Error("expected map");
    for (const source of result.display.document.sources.filter((s) => s.role === "edit-old" || s.role === "edit-new")) {
      expect(result.display.document.required).toContainEqual({ fieldId: source.fieldId, start: 0, end: source.original.length });
    }
  });

  it("E04: repeated replacements have distinct final spans and one original input boundary", () => {
    const result = review("x x\n", [{ oldString: "x", newString: "long", replaceAll: true }]);
    expect(result.display.status).toBe("complete");
    expect(result.replacements).toHaveLength(2);
    expect(result.replacements.map((r) => [r.after.start, r.after.end])).toEqual([[0, 4], [5, 9]]);
    expect(result.replacements[0]!.input).toEqual(result.replacements[1]!.input);
  });

  it("E05: closest-line diagnostic references the full untrimmed, uncut original line", () => {
    const line = `   prefix-${"x".repeat(190)}-tail​   \r\n`;
    const result = review(line, [{ oldString: `prefix-${"x".repeat(190)}-fail`, newString: "replacement" }]);
    expect(result.outcome.ok).toBe(false);
    expect(result.display.status).toBe("complete");
    if (result.display.status === "unavailable") throw new Error("expected diagnostic");
    const diagnostic = result.display.document.rows.find((r) => r.kind === "diagnostic")!;
    expect(diagnostic.required).toBe(true);
    const part = diagnostic.parts.find((p) => p.kind === "source")!;
    expect(part).toBeDefined();
    if (part.kind !== "source") throw new Error("expected original line");
    expect(part.quote).toBe("json");
    expect(slice(result, part.span)).toBe(line);
    expect(result.display.document.required).toContainEqual(part.span);
  });

  it.each([
    ["\uD800", "x", "y"], ["x\n", "\uD800", "y"], ["x\n", "x", "\uDC00"]
  ])("E06: lone surrogates anywhere deny review without throwing (%j)", (raw, oldString, newString) => {
    expect(review(raw!, [{ oldString: oldString!, newString: newString! }]).display).toMatchObject({ status: "unavailable", reason: "invalid-input" });
  });

  it("E07: semantic success cannot disguise an unrepresented newline-only change", () => {
    const result = review("a\n", [{ oldString: "a\n", newString: "a" }]);
    expect(result.outcome).toMatchObject({ ok: true, updated: "a" });
    expect(result.display).toMatchObject({ status: "unavailable", reason: "unrepresented-change" });
  });

  it("E08: a no-op fuzzy replacement is unchanged only when output equals raw", () => {
    const raw = "  a\n  b\n";
    const result = review(raw, [{ oldString: "    a\n    b\n", newString: raw }]);
    expect(result.display.status).toBe("unchanged");
    expect(result.outcome).toMatchObject({ ok: true, updated: raw });
  });

  it("E09: a large successful edit remains unavailable on diff budget exhaustion", () => {
    const raw = Array.from({ length: 1100 }, (_, i) => `line ${i}\n`).join("");
    const result = review(raw, [{ oldString: "line 500\n", newString: "changed\n" }]);
    expect(result.outcome.ok).toBe(true);
    expect(result.display).toMatchObject({ status: "unavailable", reason: "budget" });
  });

  it("E10: internal offset-map failure cannot return complete", () => {
    const original = textApi.fileEditTextMap;
    const spy = vi.spyOn(textApi, "fileEditTextMap").mockImplementationOnce((raw) => ({ ...original(raw), offset: () => NaN }));
    try {
      expect(review("old\n", [{ oldString: "old", newString: "new" }]).display).toMatchObject({ status: "unavailable", reason: "source-map" });
    } finally { spy.mockRestore(); }
  });

  it("E11: replacement spans include both splice-ending repair directions", () => {
    for (const [raw, oldString, newString, expected] of [
      ["a\rX\n", "X", "", ""],
      ["keep\rbody\n", "body", "\nchanged", "\r\nchanged"],
      ["head\rbody\n", "head\rbody", "changed\n", "changed\r\n"]
    ]) {
      const result = review(raw!, [{ oldString: oldString!, newString: newString! }]);
      expect(result.outcome).toEqual(editsApi.applyFileEdits(raw!, [{ oldString: oldString!, newString: newString! }]));
      if (result.outcome.ok) {
        expect(result.replacements).toHaveLength(1);
        expect(slice(result, result.replacements[0]!.after)).toBe(expected);
      } else expect(result.replacements).toEqual([]);
    }
  });
});
