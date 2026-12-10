import { describe, expect, it } from "vitest";
import type { MemorySearchResult } from "../types.js";
import { lateFoldAndCut } from "./late-fact-fold.js";

// Deterministic synthetic rows (invented content): no store, no model call. The cut is a plain slice and neighbours are the identity.
const stamp = "2026-01-01T00:00:00.000Z";
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
function turn(id: string, content: string): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0, createdAt: stamp, updatedAt: stamp }, score: 1 };
}
function fact(id: string, sources: string[], object: string): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", kind: "semantic", content: id, tags: [], importance: 0, createdAt: stamp, updatedAt: stamp,
    metadata: { fact: { version: "conversation-fact/v1", object, sourceRecordIds: sources, sourceTurnIds: [], sourceSpans: [] } } }, score: 1 };
}
const run = (rows: MemorySearchResult[], limit: number) =>
  lateFoldAndCut(rows, true, undefined, (r) => r, (r) => r.slice(0, limit));

describe("a fold is accepted only while the fact or a value-carrying source survives the cut", () => {
  it("limit 1: a credited non-carrier ranked above the carrier does not stand in for the value", () => {
    // F's object is Porto. T3 names it (carrier); T6 does not (it only completes the thought) and ranks above T3 in the raw leg.
    const rows = [fact("F", ["T3", "T6"], "Porto"), turn("T6", "the second city was lovely"), turn("T3", "we saw Lisbon and Porto")];
    const out = ids(run(rows, 1));
    expect(["F", "T3"]).toContain(out[0]);
  });

  it("limit 2: the same shape with a second fact in front still returns the fact or its carrier", () => {
    const rows = [fact("F", ["T3", "T6"], "Porto"), fact("G", ["S"], "value"), turn("S", "an unrelated note"), turn("T6", "the second city was lovely"), turn("T3", "we saw Lisbon and Porto")];
    const out = ids(run(rows, 2));
    expect(out.some((id) => id === "F" || id === "T3")).toBe(true);
  });
});
