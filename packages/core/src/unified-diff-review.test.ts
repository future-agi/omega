import { describe, expect, it } from "vitest";
import * as diff from "./unified-diff.js";
import type { CoreDiffReview, CoreReviewDocument, UnifiedDiffOptions } from "./unified-diff.js";

function review(path: string, before: string, after: string, options?: UnifiedDiffOptions): CoreDiffReview {
  const api = diff as typeof diff & { structuredUnifiedDiff?: (p: string, a: string, b: string, o?: UnifiedDiffOptions) => CoreDiffReview };
  expect(api.structuredUnifiedDiff, "K1-CORE-DIFF-API").toBeTypeOf("function");
  return api.structuredUnifiedDiff!(path, before, after, options);
}

function complete(result: CoreDiffReview): CoreReviewDocument {
  expect(result.status).toBe("complete");
  if (result.status !== "complete") throw new Error("expected mapped diff");
  return result.document;
}

// Test-only rendering of raw recipes: LF remains in the span inventory but is structural per row.
function legacyText(document: CoreReviewDocument): string {
  return document.rows.map((row) => row.parts.map((part) => {
    if (part.kind === "literal") return part.text;
    const source = document.sources.find((item) => item.fieldId === part.span.fieldId)!;
    const text = source.original.slice(part.span.start, part.span.end);
    return part.quote === "json" ? JSON.stringify(text) : text;
  }).join("").replace(/\n$/u, "")).join("\n");
}

function assertMap(document: CoreReviewDocument): void {
  expect(new Set(document.sources.map((s) => s.fieldId)).size).toBe(document.sources.length);
  expect(new Set(document.rows.map((r) => r.rowId)).size).toBe(document.rows.length);
  for (const span of [...document.required, ...document.rows.flatMap((r) => r.parts.flatMap((p) => p.kind === "source" ? [p.span] : []))]) {
    const source = document.sources.find((s) => s.fieldId === span.fieldId)!;
    expect(source).toBeDefined();
    expect(Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end)).toBe(true);
    expect(span.start).toBeGreaterThanOrEqual(0);
    expect(span.end).toBeGreaterThanOrEqual(span.start);
    expect(span.end).toBeLessThanOrEqual(source.original.length);
    for (const offset of [span.start, span.end]) {
      const high = source.original.charCodeAt(offset - 1), low = source.original.charCodeAt(offset);
      expect(high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff).toBe(false);
    }
  }
  for (const row of document.rows.filter((r) => r.kind === "add" || r.kind === "del")) {
    expect(row.required).toBe(true);
    for (const part of row.parts) if (part.kind === "source") expect(document.required).toContainEqual(part.span);
  }
}

describe("K1 Core structured diff", () => {
  it("D01: uses unchanged only for identical originals", () => {
    const result = review("p", "a\n", "a\n");
    expect(result.status).toBe("unchanged");
    if (result.status !== "unchanged") throw new Error("expected identical originals");
    expect(result.document.rows).toEqual([]);
    expect(result.document.sources.map((s) => s.original)).toEqual(["p", "a\n", "a\n"]);
  });

  it.each([
    ["p", "\uD800", "x"], ["p", "x", "\uDC00"], ["\uD800", "x", "y"],
    ["p", "\uD800", "\uD800"]
  ])("D02: refuses a lone surrogate at each original boundary (%j)", (path, before, after) => {
    expect(review(path!, before!, after!)).toMatchObject({ status: "unavailable", reason: "invalid-input" });
  });

  it("D03: distinguishes budget exhaustion from equality", () => {
    const before = Array.from({ length: 1100 }, (_, i) => `line ${i}\n`).join("");
    expect(diff.unifiedDiff("p", before, before + "extra\n")).toBe("");
    expect(review("p", before, before + "extra\n")).toMatchObject({ status: "unavailable", reason: "budget" });
  });

  it.each([["a", "a\n"], ["a\n", "b"], ["a\n", "﻿a\n"], ["", "\n"]])(
    "D04: never certifies an unrepresented newline/BOM/empty-file change (%j)", (before, after) => {
      expect(review("p", before!, after!)).toMatchObject({ status: "unavailable", reason: "unrepresented-change" });
    }
  );

  it.each([NaN, Infinity, -1, 0.5])("D05: invalid context %s is typed, not thrown", (context) => {
    expect(review("p", "a\n", "b\n", { context })).toMatchObject({ status: "unavailable", reason: "invalid-input" });
  });

  it("D06: keeps original CRLF, hidden payloads, path override and scalar boundaries", () => {
    const before = "head\r\nold\u{1F680}\r\ntail\r\n";
    const after = "head\r\nnew\u{1F680}\u001b\r\ntail\r\n";
    const document = complete(review("original​.ts", before, after, { path: "shown‮.ts", context: 0 }));
    expect(document.sources.map((s) => s.original)).toEqual(["original​.ts", before, after, "shown‮.ts"]);
    assertMap(document);
    const changed = document.rows.filter((r) => r.kind === "add" || r.kind === "del").map((r) => {
      const part = r.parts.find((p) => p.kind === "source")!;
      if (part.kind !== "source") throw new Error("expected source");
      return document.sources.find((s) => s.fieldId === part.span.fieldId)!.original.slice(part.span.start, part.span.end);
    });
    expect(changed).toEqual(["old\u{1F680}\r\n", "new\u{1F680}\u001b\r\n"]);
    expect(legacyText(document)).toBe(diff.unifiedDiff("original​.ts", before, after, { path: "shown‮.ts", context: 0 }));
  });

  it.each([
    ["a\nb\nc\n", "a\nB\nc\n"], ["", "one\ntwo\n"], ["one\ntwo\n", ""],
    ["old", "new"], ["a\r\nb\r\n", "a\r\nB\r\n"],
    ["x\na\nb\nc\nd\ne\nf\ny\n", "X\na\nb\nc\nd\ne\nf\nY\n"]
  ])("D07: mapped output is byte-equal to legacy output (%j)", (before, after) => {
    for (const context of [0, 1, 3]) {
      const prior = diff.unifiedDiff("file.ts", before!, after!, { context });
      const document = complete(review("file.ts", before!, after!, { context }));
      assertMap(document);
      expect(Buffer.from(legacyText(document))).toEqual(Buffer.from(prior));
      expect(diff.unifiedDiff("file.ts", before!, after!, { context })).toBe(prior);
    }
  });

  it("D08: inventories every separated change even with zero context", () => {
    const document = complete(review("p", "a\nb\nc\nd\ne\n", "A\nb\nc\nd\nE\n", { context: 0 }));
    const rows = document.rows.filter((r) => r.kind === "add" || r.kind === "del");
    expect(rows).toHaveLength(4);
    assertMap(document);
    expect(document.rows.filter((r) => r.kind === "hunk")).toHaveLength(2);
  });
});
