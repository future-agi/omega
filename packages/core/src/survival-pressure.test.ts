import { describe, expect, it } from "vitest";
import {
  assessSurvival,
  innovationPressureFrom,
  reproduceSurvivor,
  selectSurvivors,
  type SurvivalEntity
} from "./index.js";

const e = (id: string, successRate: number, over: Partial<SurvivalEntity> = {}): SurvivalEntity => ({
  id, kind: "skill", successRate, sampleSize: 10, ...over
});

describe("omega-survival-pressure/v0 — selection + status", () => {
  it("assigns thriving / viable / at_risk by fitness", () => {
    const r = assessSurvival([e("a", 0.9), e("b", 0.55), e("c", 0.2)]);
    const byId = Object.fromEntries(r.assessments.map((a) => [a.entityId, a.status]));
    expect(byId.a).toBe("thriving");
    expect(byId.b).toBe("viable");
    expect(byId.c).toBe("at_risk");
    expect(r.atRiskCount).toBe(1);
  });

  it("staleness erodes fitness (use it or lose it)", () => {
    const fresh = assessSurvival([e("x", 0.8, { lastValuableAt: 1000 })], { stalenessMs: 100, now: 1050 });
    const stale = assessSurvival([e("x", 0.8, { lastValuableAt: 1000 })], { stalenessMs: 100, now: 2000 });
    expect(stale.assessments[0]!.fitness).toBeLessThan(fresh.assessments[0]!.fitness);
  });
});

describe("omega-survival-pressure/v0 — necessity → invention (innovation pressure)", () => {
  it("rises as population fitness falls", () => {
    expect(innovationPressureFrom({ populationFitness: 0.9 })).toBeLessThan(innovationPressureFrom({ populationFitness: 0.2 }));
  });
  it("rises with resource scarcity (constraint-driven)", () => {
    const abundant = innovationPressureFrom({ populationFitness: 0.6, resourceScarcity: 0 });
    const starving = innovationPressureFrom({ populationFitness: 0.6, resourceScarcity: 1 });
    expect(starving).toBeGreaterThan(abundant);
  });
  it("rises with a competitor threat (Red Queen)", () => {
    const safe = innovationPressureFrom({ populationFitness: 0.6, competitorThreat: 0 });
    const threatened = innovationPressureFrom({ populationFitness: 0.6, competitorThreat: 1 });
    expect(threatened).toBeGreaterThan(safe);
  });
  it("is bounded 0..1", () => {
    expect(innovationPressureFrom({ populationFitness: 0, resourceScarcity: 1, competitorThreat: 1, recentFailureRate: 1 })).toBeLessThanOrEqual(1);
    expect(innovationPressureFrom({ populationFitness: 1 })).toBeGreaterThanOrEqual(0);
  });
});

describe("omega-survival-pressure/v0 — selection under scarcity is a reversible proposal", () => {
  const pop = [e("a", 0.95), e("b", 0.8), e("c", 0.5), e("d", 0.1)];

  it("the fittest survive within the carrying capacity; the rest are culled", () => {
    const sel = selectSurvivors(pop, 2);
    expect(sel.survivors).toEqual(["a", "b"]); // fittest two
    expect(sel.culled.map((c) => c.entityId).sort()).toEqual(["c", "d"]);
  });

  it("culling is a REVERSIBLE proposal (applied:false + a revive rollback ref) — never an auto-delete", () => {
    const sel = selectSurvivors(pop, 2);
    expect(sel.applied).toBe(false);
    expect(sel.rollbackRef).toMatch(/^revive-culled:\/\//);
  });

  it("tighter capacity raises the innovation pressure (scarcity forces innovation)", () => {
    const loose = selectSurvivors(pop, 3).innovationPressure;
    const tight = selectSurvivors(pop, 1).innovationPressure;
    expect(tight).toBeGreaterThan(loose);
  });

  it("a capacity >= population culls no one; is deterministic", () => {
    expect(selectSurvivors(pop, 10).culled).toEqual([]);
    expect(selectSurvivors(pop, 2).fingerprint).toBe(selectSurvivors(pop, 2).fingerprint);
  });

  it("can explicitly cull at-risk entities even under carrying capacity", () => {
    const sel = selectSurvivors(pop, 4, { cullAtRisk: true });
    expect(sel.survivors).toEqual(["a", "b", "c"]);
    expect(sel.culled).toEqual([
      { entityId: "d", kind: "skill", fitness: 0.1, reason: "unfit" },
    ]);
  });
});

describe("omega-survival-pressure/v0 — reproduction is a reversible offspring proposal", () => {
  it("creates an offspring that inherits caller-defined parent traits", () => {
    const proposal = reproduceSurvivor(
      { id: "parent", role: "builder", tools: ["parse_table"] },
      {
        parentId: "parent",
        offspringId: "child",
        generation: 2,
        inheritedTraits: ["role", "tools"],
        inherit: (parent, context) => ({
          id: context.offspringId,
          role: parent.role,
          tools: parent.tools,
        }),
      }
    );

    expect(proposal.applied).toBe(false);
    expect(proposal.parentId).toBe("parent");
    expect(proposal.offspringId).toBe("child");
    expect(proposal.entity).toEqual({ id: "child", role: "builder", tools: ["parse_table"] });
    expect(proposal.inheritedTraits).toEqual(["role", "tools"]);
    expect(proposal.rollbackRef).toMatch(/^remove-offspring:\/\//);
  });
});

describe("omega-survival-pressure/v0 — minSampleSize: insufficient evidence is not unfitness", () => {
  it("never classifies a zero-sample entity at_risk (default minSampleSize 1), so cullAtRisk cannot remove it as unfit", () => {
    // The cull-the-innocent scenario: members that have not executed yet have successRate 0 /
    // sampleSize 0 — without the floor they'd be culled as "unfit" before ever running.
    const unsampled = e("newcomer", 0, { sampleSize: 0 });
    const proven = e("veteran", 0.9);
    const failed = e("loser", 0.1); // sampled AND bad — genuinely unfit

    const report = assessSurvival([unsampled, proven, failed]);
    const byId = Object.fromEntries(report.assessments.map((a) => [a.entityId, a.status]));
    expect(byId.newcomer).toBe("viable"); // protected: no evidence, no verdict
    expect(byId.loser).toBe("at_risk"); // real observed failure still counts

    const selection = selectSurvivors([unsampled, proven, failed], 3, { cullAtRisk: true });
    expect(selection.survivors).toContain("newcomer");
    expect(selection.culled.map((c) => c.entityId)).toEqual(["loser"]);
    expect(selection.culled[0]?.reason).toBe("unfit");
  });

  it("capacity overflow still trims an unsampled entity by rank (capacity is physical, unfitness is evidence)", () => {
    const unsampled = e("newcomer", 0, { sampleSize: 0 });
    const a = e("a", 0.9);
    const b = e("b", 0.8);
    const selection = selectSurvivors([unsampled, a, b], 2, { cullAtRisk: true });
    expect(selection.survivors).toEqual(["a", "b"]);
    expect(selection.culled).toEqual([
      { entityId: "newcomer", kind: "skill", fitness: 0, reason: "over_capacity" }
    ]);
  });

  it("minSampleSize above 1 widens the protection window", () => {
    const thinlySampled = e("thin", 0.1, { sampleSize: 2 }); // bad rate but only 2 samples
    const report = assessSurvival([thinlySampled], { minSampleSize: 3 });
    expect(report.assessments[0]?.status).toBe("viable");
    const strict = assessSurvival([thinlySampled], { minSampleSize: 2 });
    expect(strict.assessments[0]?.status).toBe("at_risk");
  });
});
