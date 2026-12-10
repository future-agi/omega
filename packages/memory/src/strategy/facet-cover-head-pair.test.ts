import { expect, it } from "vitest";
import type { MemoryRecord, MemorySearchResult } from "../types.js";
import { coverMemoryQueryFacets, planMemoryQueryVariants } from "./query-variants.js";
import { lateFoldAndCut } from "../rank/late-fact-fold.js";

// Deterministic synthetic rows (invented content): no store and no model call.
const text = "How long between Ada starting pottery and joining choir?";
const stamp = "2026-01-01T00:00:00.000Z";
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
const raw = (id: string, content: string, score: number): MemorySearchResult => ({
  record: { id, scope: "workspace", workspaceId: "w", content, tags: [], importance: 0, createdAt: stamp, updatedAt: stamp, metadata: {} } as MemoryRecord, score
});
const factRow = (id: string, sources: string[], score = 0.2): MemorySearchResult => ({
  record: { id, scope: "workspace", workspaceId: "w", kind: "semantic", content: id, tags: [], importance: 0, createdAt: stamp, updatedAt: stamp,
    metadata: { fact: { version: "conversation-fact/v1", object: "value", sourceRecordIds: sources, sourceTurnIds: [], sourceSpans: [] } } } as MemoryRecord, score
});
type Cover = (rows: readonly MemorySearchResult[], plan: NonNullable<ReturnType<typeof planMemoryQueryVariants>>, limit: number, placed?: Set<string>) => MemorySearchResult[];

it("a pair the base ranking already placed at the head is reported as protected", () => {
  const plan = planMemoryQueryVariants(text, { boundedQueryVariants: "fast", predicatePairRecall: true })!;
  const page = [raw("pottery", "Ada started pottery.", 0.90), raw("choir", "Ada joined choir.", 0.80), raw("foil", "Bora joined choir.", 0.5)];
  const placed = new Set<string>();
  (coverMemoryQueryFacets as Cover)(page, plan, 2, placed);
  expect([...placed].sort()).toEqual(["choir", "pottery"]);
});

it("the late fold keeps a head pair the cover reported, instead of crediting a source above it", () => {
  const plan = planMemoryQueryVariants(text, { boundedQueryVariants: "fast", predicatePairRecall: true })!;
  const page = [raw("pottery", "Ada started pottery.", 0.90), raw("choir", "Ada joined choir.", 0.80), factRow("F", ["S"]), raw("S", "a note", 0.1)];
  const placed = new Set<string>();
  const ordered = (coverMemoryQueryFacets as Cover)(page, plan, 2, placed);
  const out = lateFoldAndCut(ordered, true, undefined, (r) => r, (r) => r.slice(0, 2), placed);
  expect(ids(out).sort()).toEqual(["choir", "pottery"]);
});
