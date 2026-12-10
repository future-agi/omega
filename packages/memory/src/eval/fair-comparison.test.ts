/** Fair comparison: leave-one-conversation-out selection and every refusal, against hand-worked numbers. */
import { describe, expect, it } from "vitest";
import { buildFairComparison, type ComparisonSide, type ConfigurationDraw } from "./fair-comparison.js";

const qs = [
  ["q1", "g1"],
  ["q2", "g1"],
  ["q3", "g2"],
  ["q4", "g2"]
] as const;
const draw = (configurationId: string, scores: number[]): ConfigurationDraw => ({
  configurationId,
  results: qs.map(([questionId, groupId], i) => ({ questionId, groupId, score: scores[i] as number }))
});
const side = (name: string, draws: ConfigurationDraw[], pool = "grid of two"): ComparisonSide => ({ side: name, draws, pool });

const ours = side("ours", [draw("A", [1, 1, 0, 0]), draw("B", [0, 0, 1, 1])]);
const theirs = side("theirs", [draw("X", [1, 0, 1, 0]), draw("Y", [0, 0, 0, 0])]);

describe("buildFairComparison", () => {
  const r = buildFairComparison({ metricName: "acc", ours, theirs });
  it("in-sample picks the best config on all questions (tie -> smallest id); LOCO refits without the held-out group", () => {
    expect(r.ours.inSampleConfigurationId).toBe("A");
    expect(r.ours.inSampleMean).toBe(0.5);
    expect(r.ours.folds.map((f) => [f.heldOutGroupId, f.selectedConfigurationId, f.selectionMean])).toEqual([
      ["g1", "B", 1],
      ["g2", "A", 1]
    ]);
    // each fold's chosen config scores 0 on the group it did not see
    expect(r.ours.heldOutMean).toBe(0);
    expect(r.ours.optimism).toBe(0.5);
    expect(r.ours.distinctSelections).toBe(2);
    expect(r.theirs.heldOutMean).toBe(0.5);
    expect(r.theirs.optimism).toBe(0);
  });
  it("paired arms: in-sample is a 1-1 tie (p=1); held-out is 0 vs 2 discordant, exact p = 0.5", () => {
    expect(r.inSample.paired).toMatchObject({ onlyA: 1, onlyB: 1, pValue: 1 });
    expect(r.heldOut.paired).toMatchObject({ onlyA: 0, onlyB: 2, discordant: 2 });
    expect(r.heldOut.paired.pValue).toBeCloseTo(0.5, 12);
    expect(r.heldOut.difference).toBe(-0.5);
    expect(r.n).toBe(4);
    expect(r.groups).toBe(2);
  });
  it("the same rule is reported as text, and the pools are carried", () => {
    expect(r.selectionRule).toMatch(/leave-one-conversation-out/);
    expect(r.ours.pool).toBe("grid of two");
  });
});

describe("buildFairComparison refusals", () => {
  const base = { metricName: "acc", ours, theirs };
  it("unequal budget without a waiver; incomplete waiver", () => {
    const oneDraw = side("theirs", [draw("X", [1, 0, 1, 0])]);
    expect(() => buildFairComparison({ ...base, theirs: oneDraw })).toThrow(/Unequal configuration budget/);
    expect(() => buildFairComparison({ ...base, theirs: oneDraw, budgetWaiver: { reason: "r", declaredBy: "", flatters: "ours" } })).toThrow(/incomplete \(declaredBy\)/);
    expect(buildFairComparison({ ...base, theirs: oneDraw, budgetWaiver: { reason: "r", declaredBy: "me", flatters: "ours" } }).budgetWaiver?.flatters).toBe("ours");
  });
  it("missing pool, zero draws, duplicate configuration", () => {
    expect(() => buildFairComparison({ ...base, ours: side("ours", ours.draws, " ") })).toThrow(/where its configuration pool came from/);
    expect(() => buildFairComparison({ ...base, ours: side("ours", []) })).toThrow(/drew zero configurations/);
    expect(() => buildFairComparison({ ...base, ours: side("ours", [draw("A", [1, 1, 0, 0]), draw("A", [0, 0, 0, 0])]) })).toThrow(/twice/);
  });
  it("a single conversation cannot be held out", () => {
    const one = (id: string, s: number[]): ConfigurationDraw => ({ configurationId: id, results: qs.map(([questionId], i) => ({ questionId, groupId: "only", score: s[i] as number })) });
    expect(() =>
      buildFairComparison({ metricName: "acc", ours: side("ours", [one("A", [1, 1, 0, 0])]), theirs: side("theirs", [one("X", [1, 0, 1, 0])]) })
    ).toThrow(/at least 2 groups/);
  });
  it("sides scored on different questions are refused", () => {
    const cut = (id: string): ConfigurationDraw => ({ configurationId: id, results: draw(id, [1, 0, 1, 0]).results.slice(0, 3) });
    let message = "";
    try {
      buildFairComparison({ ...base, theirs: side("theirs", [cut("X"), cut("Y")]) });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/Side "theirs" configuration "X" score/);
  });
});
