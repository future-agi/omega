import { expect, it } from "vitest";
import type { MemoryRecord, MemorySearchResult } from "../types.js";
import { coverMemoryQueryFacets, planMemoryQueryVariants } from "./query-variants.js";

// Deterministic synthetic rows: no store and no model call.
const text = "How long between Ada starting pottery and joining choir?";
const now = "2026-01-01T00:00:00.000Z";
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
const raw = (id: string, content: string, score: number): MemorySearchResult => ({
  record: { id, scope: "workspace", workspaceId: "w", content, tags: [], importance: 0, createdAt: now, updatedAt: now, metadata: {} } as MemoryRecord, score
});
type Cover = (rows: readonly MemorySearchResult[], plan: NonNullable<ReturnType<typeof planMemoryQueryVariants>>, limit: number, placed?: Set<string>) => MemorySearchResult[];

it("coverMemoryQueryFacets reports the rows it placed to complete a two-operand pair", () => {
  const plan = planMemoryQueryVariants(text, { boundedQueryVariants: "fast", predicatePairRecall: true })!;
  const page = [raw("foil", "Bora joined choir.", 1), raw("pottery", "Ada started pottery.", 0.90), raw("choir", "Ada joined choir.", 0.80)];
  const placed = new Set<string>();
  expect(ids((coverMemoryQueryFacets as Cover)(page, plan, 2, placed)).slice(0, 2)).toEqual(["pottery", "choir"]);
  expect([...placed].sort()).toEqual(["choir", "pottery"]);
});

it("coverMemoryQueryFacets reports the head pair the base ranking already placed (it reports it so a later fold cannot push it out)", () => {
  const plan = planMemoryQueryVariants(text, { boundedQueryVariants: "fast", predicatePairRecall: true })!;
  const page = [raw("pottery", "Ada started pottery.", 0.90), raw("choir", "Ada joined choir.", 0.80), raw("foil", "Bora joined choir.", 0.5)];
  const placed = new Set<string>();
  (coverMemoryQueryFacets as Cover)(page, plan, 2, placed);
  expect([...placed].sort()).toEqual(["choir", "pottery"]);
});
