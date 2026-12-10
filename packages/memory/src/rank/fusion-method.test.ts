import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryQuery } from "../types.js";
import { fuseRankedLegs, type FusionMethod } from "./fusion.js";

const legs = [
  { id: "lexical", hits: [{ id: "a", score: 3 }, { id: "b", score: 1 }] },
  { id: "embedding", hits: [{ id: "b", score: 0.9 }, { id: "a", score: 0.2 }] }
];

describe("fuseRankedLegs method validation", () => {
  it("refuses an unknown method instead of scoring every result 0", () => {
    expect(() => fuseRankedLegs(legs, { method: "bogus" as unknown as FusionMethod })).toThrow(
      /Unknown fusion method "bogus".*"rrf" or "linear"/
    );
    expect(() => fuseRankedLegs(legs, { method: "RRF" as unknown as FusionMethod })).toThrow(TypeError);
  });

  it("still accepts rrf, linear and an omitted method", () => {
    expect(fuseRankedLegs(legs).length).toBe(2);
    expect(fuseRankedLegs(legs, { method: "rrf" }).length).toBe(2);
    expect(fuseRankedLegs(legs, { method: "linear" }).every((hit) => hit.score > 0)).toBe(true);
  });
});

describe("a store search with an unknown rankFusion", () => {
  it("rejects with the method's name instead of ordering every hit by id", async () => {
    const memory = new InMemoryMemoryStore();
    for (const content of ["Refund approval needs a manager.", "Refund emails use a template."]) {
      await memory.put({ scope: "workspace", kind: "semantic", workspaceId: "ws-fusion", content, tags: [], importance: 0.5 });
    }
    const query = (rankFusion: unknown): MemoryQuery => ({
      text: "refund approval",
      scopes: ["workspace"],
      workspaceId: "ws-fusion",
      retrieval: { mode: "hybrid", rankFusion: rankFusion as FusionMethod }
    });
    await expect(memory.search(query("bogus"))).rejects.toThrow(/Unknown fusion method "bogus"/);
    expect((await memory.search(query("rrf"))).length).toBe(2);
  });
});
