import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { DEFAULT_MEMORY_RANK_FUSION } from "./rank/index.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "./types.js";

/**
 * RANK FUSION AT THE STORE.
 *
 * `harness-os-memory-rank.test.ts` pins the fusion function. This file pins the thing that was
 * actually missing: `fuseRankedLegs` existed and shipped for weeks while `searchMemoryRecords` went on
 * ADDING the legs, so nothing the module proved reached a single user of the product.
 *
 * The defect fusion exists to close is one defect, stated three ways by three different lanes: the
 * cosine leg could only tie-break inside the lexical ordering until a hand-chosen
 * `DEFAULT_EMBEDDING_WEIGHT = 60` was applied (range-equalisation gives ~19); the graph leg is still
 * structurally outbid, 1.1852 of realised range against lexical's 5.3713; and a BM25 default that
 * measured `+0.0412@10` at `embeddingWeight: 6` measured `−0.0171@10` at 60 and had to be reverted.
 * Each is the same arithmetic error — a sum over legs whose ranges differ by 4.5× is decided by the
 * widest leg, and the "weights" on the others are decorative.
 *
 * So the properties asserted here are the ones that make that error IMPOSSIBLE rather than merely
 * currently-tuned-away, plus the governance properties that must survive the change:
 *
 *  1. SCALE INVARIANCE. Rescaling any leg by any positive constant cannot move the fused ordering.
 *     This is the property no additive law can have, and it is why no per-leg constant needs choosing.
 *  2. RANK-ONLY. Fusion permutes the admitted set. It cannot widen it, narrow it, or reach the tenant
 *     boundary — the same rule `strategy` and `rankResolution` are held to.
 *  3. `minScore` and admission stay defined on the ADDITIVE total, which is preserved in the signals
 *     bag, so a caller's threshold does not silently start meaning something else.
 *  4. Reversibility: `rankFusion: false` reproduces the additive ordering exactly.
 */

const TENANT = "ws-fusion";

function record(content: string, extra: Partial<MemoryRecord> = {}) {
  return {
    scope: "workspace" as MemoryScope,
    kind: "semantic" as const,
    content,
    tags: [] as string[],
    importance: 0.5,
    workspaceId: TENANT,
    ...extra
  };
}

function query(text: string, retrieval?: MemoryQuery["retrieval"]): MemoryQuery {
  return {
    text,
    scopes: ["workspace"] as MemoryScope[],
    limit: 50,
    workspaceId: TENANT,
    retrieval: { mode: "hybrid", ...(retrieval ?? {}) }
  };
}

/** A controlled embedder: vectors come from an exact marker, so the leg's ordering is decided here. */
function markerEmbedder(table: Readonly<Record<string, number[]>>, scale = 1) {
  return {
    id: `marker-${scale}`,
    embed(text: string): number[] {
      for (const [marker, vector] of Object.entries(table)) {
        if (text.includes(marker)) {
          return vector.map((value) => value * scale);
        }
      }
      return [0, 0, 0];
    }
  };
}

const idsOf = (hits: readonly MemorySearchResult[]): string[] => hits.map((hit) => hit.record.content);

describe("the store ORDERS by fusion when asked, and by the additive law otherwise", () => {
  const build = async () => {
    const store = new InMemoryMemoryStore({
      graph: true,
      lexical: true,
      embedder: markerEmbedder({ "[NEAR]": [1, 0, 0], "[FAR]": [0.6, 0.8, 0], quarterly: [1, 0, 0] })
    });
    await store.put(record("[NEAR] The alignment pass is redone every three months."));
    await store.put(record("[FAR] Sensor drift is logged by the metrology team."));
    await store.put(record("quarterly quarterly quarterly filing deadline"));
    return store;
  };

  it("is OFF by default, so the shipping ordering is unchanged until the constant moves", async () => {
    const store = await build();
    expect(DEFAULT_MEMORY_RANK_FUSION).toBe(false);
    expect(idsOf(await store.search(query("quarterly alignment")))).toEqual(
      idsOf(await store.search(query("quarterly alignment", { rankFusion: DEFAULT_MEMORY_RANK_FUSION })))
    );
  });

  it("`rankFusion: false` reproduces the additive ordering EXACTLY, score for score", async () => {
    const store = await build();
    const additive = await store.search(query("quarterly alignment", { rankFusion: false }));
    const plain = await store.search(query("quarterly alignment"));
    expect(additive.map((hit) => [hit.record.content, hit.score])).toEqual(
      plain.map((hit) => [hit.record.content, hit.score])
    );
  });

  it("carries the per-leg ranks that produced the position, and keeps the additive total", async () => {
    const store = await build();
    const fused = await store.search(query("quarterly alignment", { rankFusion: true }));
    const top = fused[0];
    expect(top).toBeDefined();
    const fusion = top?.signals?.fusion as JsonObject | undefined;
    expect(fusion?.method).toBe("rrf");
    const legs = (fusion?.legs ?? []) as { leg: string; rank: number }[];
    expect(legs.length).toBeGreaterThan(0);
    // Every leg named is a real leg, and each reports a 1-based rank.
    for (const leg of legs) {
      expect(["lexical", "embedding", "graph", "bm25"]).toContain(leg.leg);
      expect(leg.rank).toBeGreaterThanOrEqual(1);
    }
    // The additive number is not deleted — it is what admission was decided on.
    expect(typeof top?.signals?.additiveScore).toBe("number");
    expect(top?.signals?.additiveScore as number).toBeGreaterThan(0);
  });

  it("accepts `\"linear\"` as the other published method", async () => {
    const store = await build();
    const fused = await store.search(query("quarterly alignment", { rankFusion: "linear" }));
    expect((fused[0]?.signals?.fusion as JsonObject | undefined)?.method).toBe("linear");
  });
});

/**
 * THE PROPERTY THE WHOLE LANE IS FOR.
 *
 * An additive law over legs is a function of the legs' MAGNITUDES, so rescaling one leg re-ranks the
 * result — which is precisely why `DEFAULT_EMBEDDING_WEIGHT` had to be hand-chosen and why a leg
 * defaulted ON had to be reverted a day later. Fusion is a function of the legs' ORDERS only, so the
 * same rescaling is a no-op. Asserted on a real store rather than on the fusion function, because the
 * function's scale-freeness was never the thing in doubt — its reaching the product was.
 */
describe("rescaling a leg cannot move a fused ranking, and does move an additive one", () => {
  const build = async (embeddingWeight: number) => {
    const store = new InMemoryMemoryStore({
      embeddingWeight,
      // `[A]` is the better semantic match; `[B]` carries all the lexical mass. Which one wins is
      // therefore decided ENTIRELY by the relative scale of the two legs — the defect, in two records.
      embedder: markerEmbedder({ "[A]": [0.6, 0.8, 0], "[B]": [0.5, 0.8660254, 0], drift: [1, 0, 0] })
    });
    await store.put(record("[A] alignment pass notes"));
    await store.put(record("[B] drift drift drift drift log"));
    return store;
  };

  const orderAt = async (embeddingWeight: number, rankFusion: boolean): Promise<string[]> =>
    idsOf(await (await build(embeddingWeight)).search(query("drift", { rankFusion })));

  it("the ADDITIVE law inverts between the two weights the program actually shipped", async () => {
    // 6 was the weight before 2026-07-28, 60 is the shipped one, and range-equalisation gives ~19.
    // Nothing about the two records changed between these two calls except a constant nobody derived.
    expect(await orderAt(6, false)).not.toEqual(await orderAt(60, false));
  });

  it("FUSION gives the same ordering at 6, at 60 and at 6000 — the constant stops existing", async () => {
    const atSix = await orderAt(6, true);
    expect(await orderAt(60, true)).toEqual(atSix);
    expect(await orderAt(6000, true)).toEqual(atSix);
  });

  it("is invariant to rescaling the EMBEDDER's own output, not merely to the weight", async () => {
    const rescaled = async (scale: number): Promise<string[]> => {
      const store = new InMemoryMemoryStore({
        embedder: markerEmbedder({ "[A]": [0.6, 0.8, 0], "[B]": [0.5, 0.8660254, 0], drift: [1, 0, 0] }, scale)
      });
      await store.put(record("[A] alignment pass notes"));
      await store.put(record("[B] drift drift drift drift log"));
      return idsOf(await store.search(query("drift", { rankFusion: true })));
    };
    expect(await rescaled(1000)).toEqual(await rescaled(1));
  });
});

describe("fusion is RANK-ONLY — it permutes the admitted set and cannot widen or narrow it", () => {
  const build = async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    await store.put(record("the nightly ETL job is owned by the data platform team"));
    await store.put(record("the data platform team escalates to the on-call SRE"));
    for (let index = 0; index < 8; index += 1) {
      await store.put(record(`unrelated filler note number ${index} on the wiki`));
    }
    await store.put(record("a different tenant's note", { workspaceId: "ws-other" }));
    return store;
  };

  it("returns the SAME SET of records with fusion on and off", async () => {
    const store = await build();
    const off = await store.search(query("who does the nightly ETL job escalate to"));
    const on = await store.search(query("who does the nightly ETL job escalate to", { rankFusion: true }));
    expect(new Set(idsOf(on))).toEqual(new Set(idsOf(off)));
  });

  it("never reaches another tenant's record", async () => {
    const store = await build();
    const on = await store.search(query("a different tenant's note", { rankFusion: true }));
    expect(idsOf(on)).not.toContain("a different tenant's note");
  });

  it("leaves `minScore` defined on the ADDITIVE total, so a caller's threshold keeps its meaning", async () => {
    const store = await build();
    // RRF scores live around 1/(60+rank) ≈ 0.016. A threshold of 2 is meaningless on that scale and
    // would empty the result set if fusion had moved the gate; it must still mean 2 additive points.
    const gated = await store.search(query("nightly ETL job", { rankFusion: true, minScore: 2 }));
    const ungated = await store.search(query("nightly ETL job", { rankFusion: true, minScore: 0 }));
    const additiveGated = await store.search(query("nightly ETL job", { rankFusion: false, minScore: 2 }));
    expect(gated.length).toBeGreaterThan(0);
    expect(new Set(idsOf(gated))).toEqual(new Set(idsOf(additiveGated)));
    expect(gated.length).toBeLessThanOrEqual(ungated.length);
    for (const hit of gated) {
      expect(hit.signals?.additiveScore as number).toBeGreaterThan(2);
    }
  });

  it("ignores fusion in `mode: \"exact\"` — a literal lookup has one leg", async () => {
    const store = await build();
    const exact = { mode: "exact" as const };
    const off = await store.search(query("nightly ETL job", exact));
    const on = await store.search(query("nightly ETL job", { ...exact, rankFusion: true }));
    expect(on.map((hit) => [hit.record.content, hit.score])).toEqual(
      off.map((hit) => [hit.record.content, hit.score])
    );
    expect(on[0]?.signals?.fusion).toBeUndefined();
  });
});

describe("a leg that returned nothing contributes nothing", () => {
  it("an empty graph leg does not drag the ranking toward its own emptiness", async () => {
    const withGraph = new InMemoryMemoryStore({ graph: true });
    const withoutGraph = new InMemoryMemoryStore({});
    for (const store of [withGraph, withoutGraph]) {
      await store.put(record("zzqq alpha note"));
      await store.put(record("zzqq beta note"));
      await store.put(record("gamma note"));
    }
    // A query naming no known entity: the graph leg returns nothing at all.
    const a = await withGraph.search(query("zzqq", { rankFusion: true }));
    const b = await withoutGraph.search(query("zzqq", { rankFusion: true }));
    expect(idsOf(a)).toEqual(idsOf(b));
    expect(a.map((hit) => hit.score)).toEqual(b.map((hit) => hit.score));
  });
});
