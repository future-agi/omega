import { describe, expect, it } from "vitest";
import { interleaveRankings } from "./rank/index.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryScope, MemorySearchResult } from "./types.js";

/**
 * `MemoryRetrievalPolicy.legInterleave` at the store: the additive order keeps its head, and every second
 * slot goes to the embedding leg's own next choice. The marker embedder makes the cosine order the reverse
 * of the lexical order, and a small embedding weight lets the lexical leg decide the additive order.
 */

const TENANT = "ws-interleave";
const VECTORS: Readonly<Record<string, number[]>> = {
  "[A]": [0.2, 0.98, 0],
  "[B]": [0.5, 0.866, 0],
  "[C]": [0.8, 0.6, 0],
  "[D]": [0.99, 0.14, 0],
  refund: [1, 0, 0]
};

function store(): InMemoryMemoryStore {
  return new InMemoryMemoryStore({
    embeddingWeight: 0.5,
    embedder: {
      id: "marker",
      embed(text: string): number[] {
        for (const [marker, vector] of Object.entries(VECTORS)) {
          if (text.includes(marker)) {
            return vector;
          }
        }
        return [0, 0, 1];
      }
    }
  });
}

function query(retrieval: MemoryQuery["retrieval"]): MemoryQuery {
  return { text: "refund approval manager", scopes: ["workspace"] as MemoryScope[], limit: 10, workspaceId: TENANT, retrieval };
}

const contents = (hits: readonly MemorySearchResult[]): string[] => hits.map((hit) => hit.record.content);
const cosineOf = (hit: MemorySearchResult): number => Number(hit.signals?.embeddingCosine ?? 0);

async function seeded(): Promise<InMemoryMemoryStore> {
  const memory = store();
  for (const content of [
    "[A] refund approval needs a manager: refund approval manager sign-off",
    "[B] refund approval goes to a manager",
    "[C] refund emails use a template",
    "[D] approval of travel"
  ]) {
    await memory.put({ scope: "workspace", kind: "semantic", workspaceId: TENANT, content, tags: [], importance: 0.5 });
  }
  return memory;
}

describe("legInterleave on a store search", () => {
  it("keeps the additive head and gives every second slot to the embedding leg's order", async () => {
    const memory = await seeded();
    const off = await memory.search(query({ mode: "hybrid", legInterleave: false }));
    const on = await memory.search(query({ mode: "hybrid", legInterleave: true }));
    const omitted = await memory.search(query({ mode: "hybrid" }));

    expect(contents(omitted)).toEqual(contents(off));
    const byCosine = [...off].sort((left, right) => cosineOf(right) - cosineOf(left));
    expect(contents(byCosine)).not.toEqual(contents(off));
    expect(contents(on)).toEqual(contents(interleaveRankings(off, byCosine, (hit) => hit.record.id)));
    expect(contents(on)).not.toEqual(contents(off));
    expect(on[0]!.record.id).toBe(off[0]!.record.id);
    expect([...contents(on)].sort()).toEqual([...contents(off)].sort());
  });

  it("reorders the order a coverage strategy produced, so rank 1 is the coverage re-rank's rank 1", async () => {
    // `coverageRerank` re-decides its pool by score and coverage and reads its input as score order, so
    // an interleave handed to it would be undone. It runs after coverage instead.
    const memory = await seeded();
    for (const strategy of ["aggregate", "relational"] as const) {
      const off = await memory.search(query({ mode: "hybrid", strategy, legInterleave: false }));
      const on = await memory.search(query({ mode: "hybrid", strategy, legInterleave: true }));
      const byCosine = [...off].sort((left, right) => cosineOf(right) - cosineOf(left));
      expect(contents(byCosine), strategy).not.toEqual(contents(off));
      expect(contents(on), strategy).toEqual(contents(interleaveRankings(off, byCosine, (hit) => hit.record.id)));
      expect(on[0]!.record.id, strategy).toBe(off[0]!.record.id);
    }
  });

  it("changes nothing without an embedding leg, or in exact mode", async () => {
    const plain = new InMemoryMemoryStore();
    for (const content of ["Refund approval needs a manager.", "Refund emails use a template."]) {
      await plain.put({ scope: "workspace", kind: "semantic", workspaceId: TENANT, content, tags: [], importance: 0.5 });
    }
    const unembedded = (legInterleave: boolean) => plain.search(query({ mode: "hybrid", legInterleave }));
    expect(contents(await unembedded(true))).toEqual(contents(await unembedded(false)));

    const memory = await seeded();
    const exact = (legInterleave: boolean) => memory.search(query({ mode: "exact", legInterleave }));
    expect(contents(await exact(true))).toEqual(contents(await exact(false)));
  });
});
