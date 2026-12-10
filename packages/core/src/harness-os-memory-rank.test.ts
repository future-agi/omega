import { describe, expect, it } from "vitest";
import { DEFAULT_FUSION_TIES, DEFAULT_RRF_K, fuseRankedLegs } from "./harness-os-memory-rank.js";

/**
 * Rank fusion.
 *
 * The property that matters: fusion must be robust to legs whose SCORES are on different scales,
 * because they are (cosine ∈ [-1,1], BM25 unbounded, graph proximity ∈ (0,1], the hybrid law
 * unbounded). A "fusion" that just adds them is dominated by whichever leg has the biggest numbers,
 * and every weight in the system becomes decorative.
 */

describe("fuseRankedLegs — RRF (default)", () => {
  it("rewards a document ranked well by SEVERAL legs over one ranked first by a single leg", () => {
    const fused = fuseRankedLegs([
      { id: "bm25", hits: [{ id: "solo", score: 999 }, { id: "consensus", score: 3 }] },
      { id: "vector", hits: [{ id: "consensus", score: 0.9 }, { id: "other", score: 0.4 }] },
      { id: "graph", hits: [{ id: "consensus", score: 1 }] }
    ]);
    expect(fused[0]?.id).toBe("consensus");
  });

  it("ignores score MAGNITUDE entirely — a leg cannot buy rank with big numbers", () => {
    const modest = fuseRankedLegs([
      { id: "a", hits: [{ id: "x", score: 1 }, { id: "y", score: 0.9 }] },
      { id: "b", hits: [{ id: "y", score: 1 }, { id: "x", score: 0.9 }] }
    ]);
    const inflated = fuseRankedLegs([
      { id: "a", hits: [{ id: "x", score: 1_000_000 }, { id: "y", score: 1 }] },
      { id: "b", hits: [{ id: "y", score: 1 }, { id: "x", score: 0.9 }] }
    ]);
    expect(inflated.map((hit) => [hit.id, hit.score])).toEqual(modest.map((hit) => [hit.id, hit.score]));
  });

  it("computes the documented RRF formula", () => {
    const fused = fuseRankedLegs([{ id: "only", hits: [{ id: "x", score: 5 }] }]);
    expect(fused[0]?.score).toBeCloseTo(1 / (DEFAULT_RRF_K + 1), 8);
  });

  it("honours per-leg weights", () => {
    const fused = fuseRankedLegs([
      { id: "weak", hits: [{ id: "a", score: 1 }], weight: 0.1 },
      { id: "strong", hits: [{ id: "b", score: 1 }], weight: 10 }
    ]);
    expect(fused[0]?.id).toBe("b");
  });

  it("treats a document ABSENT from a leg as absent, not as zero and not as last", () => {
    // An empty graph leg (the query named no known entity) must not drag the ranking toward itself.
    const withEmptyLeg = fuseRankedLegs([
      { id: "bm25", hits: [{ id: "a", score: 3 }, { id: "b", score: 2 }] },
      { id: "graph", hits: [] }
    ]);
    const withoutIt = fuseRankedLegs([{ id: "bm25", hits: [{ id: "a", score: 3 }, { id: "b", score: 2 }] }]);
    expect(withEmptyLeg).toEqual(withoutIt);
  });

  it("explains every hit: which legs, at what rank, contributing what", () => {
    const fused = fuseRankedLegs([
      { id: "bm25", hits: [{ id: "a", score: 3 }] },
      { id: "vector", hits: [{ id: "z", score: 1 }, { id: "a", score: 0.5 }] }
    ]);
    const hit = fused.find((candidate) => candidate.id === "a");
    expect(hit?.legs.map((leg) => [leg.leg, leg.rank])).toEqual([
      ["bm25", 1],
      ["vector", 2]
    ]);
    expect(hit?.legs.every((leg) => leg.contribution > 0)).toBe(true);
    expect(Number((hit?.legs.reduce((total, leg) => total + leg.contribution, 0) ?? 0).toFixed(8))).toBe(hit?.score);
  });

  it("keeps a duplicated id's BEST rank rather than counting it twice", () => {
    const fused = fuseRankedLegs([{ id: "a", hits: [{ id: "x", score: 9 }, { id: "x", score: 1 }] }]);
    expect(fused).toHaveLength(1);
    expect(fused[0]?.legs).toHaveLength(1);
    expect(fused[0]?.legs[0]?.rank).toBe(1);
  });

  it("is stable: ties break on id, and repeated runs agree", () => {
    const legs = [{ id: "a", hits: [{ id: "zeta", score: 1 }, { id: "alpha", score: 1 }] }];
    // Equal ranks are impossible within one leg, but equal FUSED scores across legs are common.
    const fused = fuseRankedLegs([...legs, { id: "b", hits: [{ id: "alpha", score: 1 }, { id: "zeta", score: 1 }] }]);
    expect(fuseRankedLegs([...legs, { id: "b", hits: [{ id: "alpha", score: 1 }, { id: "zeta", score: 1 }] }])).toEqual(
      fused
    );
    expect(fused.map((hit) => hit.id)).toEqual(["alpha", "zeta"]);
  });

  it("tolerates empty and malformed legs without throwing", () => {
    expect(fuseRankedLegs([])).toEqual([]);
    expect(fuseRankedLegs([{ id: "a", hits: [] }])).toEqual([]);
    expect(fuseRankedLegs([{ id: "a", hits: [{ id: "", score: 1 }] }])).toEqual([]);
  });

  it("respects a limit", () => {
    const fused = fuseRankedLegs([{ id: "a", hits: [{ id: "x", score: 3 }, { id: "y", score: 2 }] }], { limit: 1 });
    expect(fused).toHaveLength(1);
  });
});

/**
 * TIES INSIDE A LEG.
 *
 * A leg whose score lands on a coarse lattice — omega's keyword leg is a sum of integer counts times
 * fixed weights, ~15 distinct scores across ~550 LoCoMo candidates — emits a fully-ordered array in
 * which most of the order is the STORE'S INSERTION ORDER. Under `"position"` fusion reads that layout
 * as a judgement. `"competition"` refuses to: a leg that could not tell two documents apart pays them
 * the same reciprocal, and the tie is left for a stage that has an opinion about it.
 */
describe("fuseRankedLegs — tie handling inside a leg", () => {
  const tied = [
    { id: "leg", hits: [{ id: "a", score: 5 }, { id: "b", score: 5 }, { id: "c", score: 5 }, { id: "d", score: 1 }] }
  ];

  it("ranks by array position when asked to, and that is NOT the default", () => {
    const positional = fuseRankedLegs(tied, { ties: "position" });
    expect(positional[0]?.score).toBeCloseTo(1 / (DEFAULT_RRF_K + 1), 8);
    expect(positional[1]?.score).toBeCloseTo(1 / (DEFAULT_RRF_K + 2), 8);
    expect(fuseRankedLegs(tied).map((hit) => hit.score)).not.toEqual(positional.map((hit) => hit.score));
  });

  it("defaults to FRACTIONAL ranking — a tied run gets its mean rank, not its first", () => {
    expect(DEFAULT_FUSION_TIES).toBe("average");
    expect(fuseRankedLegs(tied).map((hit) => hit.score)).toEqual(
      fuseRankedLegs(tied, { ties: "average" }).map((hit) => hit.score)
    );
    // a,b,c occupy ranks 1..3 and the leg has no preference inside them: expected rank 2.
    const fused = fuseRankedLegs(tied);
    const scoreOf = (id: string): number => fused.find((hit) => hit.id === id)?.score ?? 0;
    expect(scoreOf("a")).toBeCloseTo(1 / (DEFAULT_RRF_K + 2), 8);
    expect(scoreOf("a")).toBe(scoreOf("b"));
    expect(scoreOf("b")).toBe(scoreOf("c"));
    expect(fused.find((hit) => hit.id === "d")?.legs[0]?.rank).toBe(4);
  });

  it("refuses to pay a tied run the MAXIMUM reciprocal, which competition ranking does", () => {
    // The defect this rule exists for: under competition every member of a 3-wide top block is paid
    // `1/(k+1)` — exactly what a leg with a strict order pays its single best document — so the
    // coarsest leg in the stack shouts loudest. Fractional ranking prices the block at its width.
    const competition = fuseRankedLegs(tied, { ties: "competition" });
    const average = fuseRankedLegs(tied, { ties: "average" });
    expect(competition.find((hit) => hit.id === "a")?.score).toBeCloseTo(1 / (DEFAULT_RRF_K + 1), 8);
    expect(average.find((hit) => hit.id === "a")?.score).toBeLessThan(
      competition.find((hit) => hit.id === "a")?.score ?? 0
    );
  });

  it("prices a coarse leg's top BLOCK below a fine leg's top DOCUMENT — competition prices them equal", () => {
    // The whole mechanism, in one assertion. Two legs over the same ten documents: one that can only
    // tell two groups of five apart, one that orders all ten. Under competition every member of the
    // coarse leg's top block is paid `1/(k+1)` — to the last decimal what the fine leg pays the single
    // document it ranked first, five times over. Fractional ranking prices that block at its width,
    // and does so with no per-leg constant anywhere.
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const coarse = [{ id: "coarse", hits: ids.map((id, index) => ({ id, score: index < 5 ? 2 : 1 })) }];
    const fine = [{ id: "fine", hits: ids.map((id, index) => ({ id, score: 10 - index })) }];
    const best = (legs: typeof coarse, ties: "competition" | "average"): number =>
      Math.max(...fuseRankedLegs(legs, { ties }).map((hit) => hit.legs[0]?.contribution ?? 0));
    const paidAtBest = (legs: typeof coarse, ties: "competition" | "average"): number =>
      fuseRankedLegs(legs, { ties }).filter((hit) => (hit.legs[0]?.contribution ?? 0) === best(legs, ties)).length;

    expect(best(coarse, "competition")).toBeCloseTo(best(fine, "competition"), 8);
    expect(paidAtBest(coarse, "competition")).toBe(5);
    expect(paidAtBest(fine, "competition")).toBe(1);

    expect(best(coarse, "average")).toBeLessThan(best(fine, "average"));
    expect(best(coarse, "average")).toBeCloseTo(1 / (DEFAULT_RRF_K + 3), 8);
  });

  it("keeps a strictly-ordered leg identical under all three rules", () => {
    const strict = [{ id: "leg", hits: [{ id: "a", score: 3 }, { id: "b", score: 2 }, { id: "c", score: 1 }] }];
    const scores = (ties: "position" | "competition" | "average"): number[] =>
      fuseRankedLegs(strict, { ties }).map((hit) => hit.score);
    expect(scores("average")).toEqual(scores("position"));
    expect(scores("average")).toEqual(scores("competition"));
  });

  it("gives every member of a tied run the SAME reciprocal under competition ranking", () => {
    const fused = fuseRankedLegs(tied, { ties: "competition" });
    const scoreOf = (id: string): number => fused.find((hit) => hit.id === id)?.score ?? 0;
    expect(scoreOf("a")).toBe(scoreOf("b"));
    expect(scoreOf("b")).toBe(scoreOf("c"));
    expect(scoreOf("a")).toBeCloseTo(1 / (DEFAULT_RRF_K + 1), 8);
  });

  it("resumes at the competition rank after the run — 1, 1, 1, 4 and not 1, 1, 1, 2", () => {
    const fused = fuseRankedLegs(tied, { ties: "competition" });
    expect(fused.find((hit) => hit.id === "d")?.legs[0]?.rank).toBe(4);
    expect(fused.find((hit) => hit.id === "d")?.score).toBeCloseTo(1 / (DEFAULT_RRF_K + 4), 8);
  });

  it("does not let a lattice leg import its own insertion order into the fused ordering", () => {
    // Same leg, tied block permuted. Under `position` the permutation moves the fused scores; under
    // `competition` it cannot, because the leg never claimed to rank inside the block.
    const permuted = [
      { id: "leg", hits: [{ id: "c", score: 5 }, { id: "a", score: 5 }, { id: "b", score: 5 }, { id: "d", score: 1 }] }
    ];
    const scoresById = (legs: typeof tied, ties: "position" | "competition"): Record<string, number> =>
      Object.fromEntries(fuseRankedLegs(legs, { ties }).map((hit) => [hit.id, hit.score]));
    expect(scoresById(permuted, "competition")).toEqual(scoresById(tied, "competition"));
    expect(scoresById(permuted, "position")).not.toEqual(scoresById(tied, "position"));
  });

  it("still takes the BEST rank for an id a leg returned twice", () => {
    const fused = fuseRankedLegs(
      [{ id: "leg", hits: [{ id: "x", score: 9 }, { id: "y", score: 9 }, { id: "x", score: 1 }] }],
      { ties: "competition" }
    );
    expect(fused.find((hit) => hit.id === "x")?.legs[0]?.rank).toBe(1);
  });
});

describe("fuseRankedLegs — normalised linear", () => {
  it("preserves margin: a runaway leader keeps its lead", () => {
    const fused = fuseRankedLegs(
      [{ id: "a", hits: [{ id: "runaway", score: 100 }, { id: "close1", score: 2 }, { id: "close2", score: 1 }] }],
      { method: "linear" }
    );
    expect(fused[0]?.id).toBe("runaway");
    expect((fused[0]?.score ?? 0) - (fused[1]?.score ?? 0)).toBeGreaterThan(0.9);
  });

  it("min-max normalises each leg independently, so scales cannot dominate", () => {
    const fused = fuseRankedLegs(
      [
        { id: "big", hits: [{ id: "a", score: 5000 }, { id: "b", score: 4000 }] },
        { id: "small", hits: [{ id: "b", score: 0.9 }, { id: "a", score: 0.1 }] }
      ],
      { method: "linear" }
    );
    // a: 1 + 0 = 1. b: 0 + 1 = 1. A tie, decided on id — which is exactly right: the two legs
    // disagree completely, and the raw magnitudes of the "big" leg buy it nothing.
    expect(fused.map((hit) => hit.score)).toEqual([1, 1]);
  });

  it("maps a unanimous leg to 1, not 0 — no preference is not rejection", () => {
    const fused = fuseRankedLegs([{ id: "flat", hits: [{ id: "a", score: 7 }, { id: "b", score: 7 }] }], {
      method: "linear"
    });
    expect(fused.map((hit) => hit.score)).toEqual([1, 1]);
  });
});
