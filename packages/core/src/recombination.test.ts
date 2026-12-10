import { describe, it, expect } from "vitest";
import { recombineLineages, selectRecombinationPair, type Lineage } from "./recombination.js";

const lin = (id: string, genome: number): Lineage<number> => ({ id, genome, fitness: genome });
const evalNum = (g: number): number => g; // fitness = the genome value (held-out stand-in)

describe("recombineLineages — sexual recombination (keep iff beats BOTH parents)", () => {
  it("keeps a child that beats both parents and records the 2-parent lineage node", async () => {
    const res = await recombineLineages(lin("A", 3), lin("B", 4), { merge: (a, b) => a + b, evaluate: evalNum });
    expect(res.kept).toBe(true);
    expect(res.child?.fitness).toBe(7);
    expect(res.child?.id).toBe("A+B#0");
    expect(res.parents).toEqual(["A", "B"]);
  });

  it("DISCARDS when no child beats both parents (fail-closed; both parents survive)", async () => {
    const res = await recombineLineages(lin("A", 3), lin("B", 4), { merge: (a, b) => Math.min(a, b) - 1, evaluate: evalNum });
    expect(res.kept).toBe(false);
    expect(res.child).toBeUndefined();
    expect(res.reason).toContain("no child beat both");
  });

  it("from multiple candidate children, keeps the best that beats both", async () => {
    const res = await recombineLineages(lin("A", 3), lin("B", 4), { merge: () => [2, 5, 9], evaluate: evalNum });
    expect(res.kept).toBe(true);
    expect(res.child?.fitness).toBe(9);
    expect(res.candidates).toHaveLength(3);
  });

  it("respects the margin — a child must EXCEED both parents by the margin", async () => {
    const tie = await recombineLineages(lin("A", 3), lin("B", 4), { merge: () => 5, evaluate: evalNum, margin: 2 });
    expect(tie.kept).toBe(false); // 5 is not > 4 + 2
    const win = await recombineLineages(lin("A", 3), lin("B", 4), { merge: () => 7, evaluate: evalNum, margin: 2 });
    expect(win.kept).toBe(true); // 7 > 4 + 2
  });

  it("a betterThan override can veto every child (e.g. a strict Bayesian test)", async () => {
    const res = await recombineLineages(lin("A", 3), lin("B", 4), { merge: () => 100, evaluate: evalNum, betterThan: () => false });
    expect(res.kept).toBe(false);
  });
});

describe("selectRecombinationPair — high fitness × high divergence", () => {
  it("picks the highest fitness×distance pair (distant lineages carry different building blocks)", () => {
    const pop = [lin("A", 1), lin("B", 10), lin("C", 9)];
    const dist = (x: Lineage<number>, y: Lineage<number>): number => Math.abs(x.genome - y.genome) / 10;
    const pair = selectRecombinationPair(pop, dist);
    expect(pair?.map((p) => p.id).sort()).toEqual(["A", "B"]);
  });

  it("returns undefined for a population smaller than 2", () => {
    expect(selectRecombinationPair([lin("A", 1)], () => 1)).toBeUndefined();
  });
});
