import { describe, expect, it } from "vitest";
import type { MemorySearchResult } from "../types.js";
import { lateFoldAndCut } from "./late-fact-fold.js";

// Deterministic synthetic rows: no store, no model call. The cut is a plain slice and neighbours are the identity.
const now = "2026-01-01T00:00:00.000Z";
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
function turn(id: string, content = id): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0, createdAt: now, updatedAt: now }, score: 1 };
}
function fact(id: string, sources: string[], object = "value"): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", kind: "semantic", content: id, tags: [], importance: 0, createdAt: now, updatedAt: now,
    metadata: { fact: { version: "conversation-fact/v1", object, sourceRecordIds: sources, sourceTurnIds: [], sourceSpans: [] } } }, score: 1 };
}
const run = (rows: MemorySearchResult[], limit: number, protectedIds?: ReadonlySet<string>) =>
  // The sixth argument is the protected ids of a facet cover; an older build ignores it.
  (lateFoldAndCut as (...args: unknown[]) => MemorySearchResult[])(rows, true, undefined, (r: readonly MemorySearchResult[]) => r, (r: readonly MemorySearchResult[]) => r.slice(0, limit), protectedIds);

describe("lateFoldAndCut", () => {
  it("a restored fact whose source the unfolded cut returned is not left without its evidence", () => {
    // Slice cut, limit 1. Unfolded cut is [S], the only evidence of R. The fold round restores F2 and R, then serves [A].
    const rows = [turn("S"), fact("F1", ["A"]), fact("F2", ["B"]), fact("R", ["S"]), turn("A"), turn("B")];
    expect(ids(run(rows, 1))).toEqual(["S"]);
  });

  it("a protected row the unfolded cut returns stays returned when credited sources would push it out", () => {
    // Unfolded cut at limit 2 is [P, Q]. Folding F1 into A and F2 into B credits A and B above Q.
    const rows = [turn("P"), turn("Q"), fact("F1", ["A"]), fact("F2", ["B"]), turn("A"), turn("B")];
    expect(ids(run(rows, 2))).toEqual(["A", "B"]);
    expect(ids(run(rows, 2, new Set(["P", "Q"])))).toEqual(["P", "Q"]);
  });

  it("without a protected id the result is unchanged", () => {
    const rows = [turn("P"), turn("Q"), fact("F1", ["A"]), turn("A")];
    expect(ids(run(rows, 2, new Set()))).toEqual(ids(run(rows, 2)));
  });
});
