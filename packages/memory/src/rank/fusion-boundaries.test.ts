import { describe, expect, it } from "vitest";
import { fuseRankedLegs, type RankedLeg } from "./fusion.js";
import { interleaveRankings } from "./interleave.js";
import { resolveRankTies } from "./resolution.js";

const leg = (id: string, scores: Array<[string, number]>, weight?: number): RankedLeg => ({
  id, hits: scores.map(([docId, score]) => ({ id: docId, score })), ...(weight !== undefined ? { weight } : {})
});

describe("rank fusion arithmetic", () => {
  it("RRF pays weight/(k+rank) per leg and sums across legs, exactly", () => {
    const out = fuseRankedLegs([leg("a", [["x", 9], ["y", 5]], 2), leg("b", [["y", 1], ["x", 0.5]], 1)], { k: 10, ties: "position" });
    const x = out.find((h) => h.id === "x")!;
    const y = out.find((h) => h.id === "y")!;
    expect(x.score).toBeCloseTo(2 / 11 + 1 / 12, 7);
    expect(y.score).toBeCloseTo(2 / 12 + 1 / 11, 7);
    expect(x.legs.map((l) => [l.leg, l.rank])).toEqual([["a", 1], ["b", 2]]);
    expect(out[0]!.id).toBe("x");
  });

  it("no legs, empty legs and legs of invalid hits produce an empty ranking", () => {
    expect(fuseRankedLegs([])).toEqual([]);
    expect(fuseRankedLegs([leg("a", [])])).toEqual([]);
    expect(fuseRankedLegs([{ id: "a", hits: [{ id: "", score: 1 }, { id: undefined as never, score: 1 }] }])).toEqual([]);
    expect(fuseRankedLegs([undefined as never, { id: "z", hits: null as never }])).toEqual([]);
  });

  it("a duplicate id inside one leg keeps its best rank and counts once", () => {
    const out = fuseRankedLegs([leg("a", [["x", 3], ["y", 2], ["x", 1]])], { ties: "position" });
    expect(out.find((h) => h.id === "x")!.legs).toHaveLength(1);
    expect(out.find((h) => h.id === "x")!.legs[0]!.rank).toBe(1);
  });

  it("a document missing from a leg gets no contribution from it (not rank last, not zero)", () => {
    const out = fuseRankedLegs([leg("a", [["x", 2], ["y", 1]]), leg("b", [["x", 1]])]);
    expect(out.find((h) => h.id === "y")!.legs.map((l) => l.leg)).toEqual(["a"]);
  });

  it("ties break on id, so the output is stable across input order", () => {
    const one = fuseRankedLegs([leg("a", [["b", 1]]), leg("c", [["a", 1]])]);
    const two = fuseRankedLegs([leg("c", [["a", 1]]), leg("a", [["b", 1]])]);
    expect(one.map((h) => h.id)).toEqual(["a", "b"]);
    expect(two.map((h) => h.id)).toEqual(["a", "b"]);
  });

  it("limit keeps the first N, and limit 0 keeps none", () => {
    const l = leg("a", [["x", 3], ["y", 2], ["z", 1]]);
    expect(fuseRankedLegs([l], { limit: 2 }).map((h) => h.id)).toEqual(["x", "y"]);
    expect(fuseRankedLegs([l], { limit: 0 })).toEqual([]);
    expect(fuseRankedLegs([l], { limit: 99 })).toHaveLength(3);
  });
});

describe("rank fusion tie rules", () => {
  const tied = leg("a", [["p", 5], ["q", 5], ["r", 5], ["s", 1]]);
  const rank = (ties: "position" | "competition" | "average", id: string) =>
    fuseRankedLegs([tied], { ties }).find((h) => h.id === id)!.legs[0]!.rank;
  it("position keeps the index, competition gives the run its best rank, average its mean", () => {
    expect([rank("position", "p"), rank("position", "q"), rank("position", "r"), rank("position", "s")]).toEqual([1, 2, 3, 4]);
    expect([rank("competition", "p"), rank("competition", "r"), rank("competition", "s")]).toEqual([1, 1, 4]);
    expect([rank("average", "p"), rank("average", "q"), rank("average", "r"), rank("average", "s")]).toEqual([2, 2, 2, 4]);
  });
  it("a fully tied leg under average gives every document the same contribution", () => {
    const out = fuseRankedLegs([leg("a", [["x", 1], ["y", 1], ["z", 1]])]);
    expect(new Set(out.map((h) => h.score)).size).toBe(1);
  });
  it("NaN scores do not tie with each other by accident of ordering", () => {
    const out = fuseRankedLegs([leg("a", [["x", Number.NaN], ["y", Number.NaN]])]);
    expect(out).toHaveLength(2);
    for (const h of out) expect(Number.isFinite(h.score)).toBe(true);
  });
});

describe("linear fusion", () => {
  it("min-max normalises per leg, so the biggest range does not dominate", () => {
    const out = fuseRankedLegs([leg("big", [["x", 1000], ["y", 0]]), leg("small", [["y", 0.9], ["x", 0.1]])], { method: "linear" });
    expect(out.find((h) => h.id === "x")!.score).toBeCloseTo(1 + 0, 7);
    expect(out.find((h) => h.id === "y")!.score).toBeCloseTo(0 + 1, 7);
  });
  it("a unanimous leg (all scores equal) contributes 1 to each, not 0", () => {
    const out = fuseRankedLegs([leg("a", [["x", 4], ["y", 4]])], { method: "linear" });
    expect(out.map((h) => h.score)).toEqual([1, 1]);
  });
  it("a non-finite score contributes 0 and does not poison the others", () => {
    const out = fuseRankedLegs([leg("a", [["x", Number.POSITIVE_INFINITY], ["y", 2], ["z", 1]])], { method: "linear" });
    expect(out.find((h) => h.id === "x")!.score).toBe(0);
    expect(out.find((h) => h.id === "y")!.score).toBe(1);
    expect(out.find((h) => h.id === "z")!.score).toBe(0);
  });
});

describe("rank fusion rejects parameters that would corrupt the ordering", () => {
  const legs = [leg("a", [["x", 2], ["y", 1]])];
  it.each([-1, -5, Number.NaN, Number.POSITIVE_INFINITY])("rejects k = %s (k=-1 makes rank 1 divide by zero)", (k) => {
    expect(() => fuseRankedLegs(legs, { k })).toThrow(RangeError);
  });
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("rejects leg weight %s", (weight) => {
    expect(() => fuseRankedLegs([leg("a", [["x", 1]], weight)])).toThrow(RangeError);
  });
  it.each([-1, 1.5, Number.NaN])("rejects limit %s", (limit) => {
    expect(() => fuseRankedLegs(legs, { limit })).toThrow(RangeError);
  });
  it("accepts k = 0 and weight 0", () => {
    expect(fuseRankedLegs(legs, { k: 0 })[0]!.score).toBeCloseTo(1, 7);
    expect(fuseRankedLegs([leg("a", [["x", 1]], 0)])[0]!.score).toBe(0);
  });
});

describe("interleave and tie resolution invariants (property loops)", () => {
  const id = (n: number) => String(n);
  it("interleave is a permutation of primary, keeps the head, and ignores foreign ids", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const n = 1 + (seed % 12);
      const primary = Array.from({ length: n }, (_, i) => i);
      const secondary = [...primary, 1000 + seed].sort((a, b) => ((a * 7919 + seed) % 13) - ((b * 7919 + seed) % 13));
      const out = interleaveRankings(primary, secondary, (v) => id(v));
      expect([...out].sort((a, b) => a - b)).toEqual(primary);
      expect(out[0]).toBe(primary[0]);
    }
  });
  it("interleave of identical orders is the identity; empty and single are safe", () => {
    expect(interleaveRankings([1, 2, 3, 4], [1, 2, 3, 4], id)).toEqual([1, 2, 3, 4]);
    expect(interleaveRankings([], [1], id)).toEqual([]);
    expect(interleaveRankings([7], [8, 9], id)).toEqual([7]);
    expect(interleaveRankings([1, 2, 3], [], id)).toEqual([1, 2, 3]);
  });
  it("resolveRankTies returns the same array when nothing ties, and never moves a record across a score boundary", () => {
    const distinct = [{ s: 3, k: 0 }, { s: 2, k: 9 }, { s: 1, k: 5 }];
    let called = 0;
    expect(resolveRankTies(distinct, { scoreOf: (v) => v.s, resolutionOf: () => { called += 1; return (v) => v.k; } })).toBe(distinct);
    expect(called).toBe(0);
    for (let seed = 1; seed <= 40; seed += 1) {
      const ranked = Array.from({ length: 10 }, (_, i) => ({ s: 10 - Math.floor((i + seed % 3) / 3), k: (i * seed) % 7, i }));
      const out = resolveRankTies(ranked, { scoreOf: (v) => v.s, resolutionOf: () => (v) => v.k });
      expect(out.map((v) => v.s)).toEqual(ranked.map((v) => v.s));
      expect(new Set(out.map((v) => v.i)).size).toBe(ranked.length);
    }
  });
});
