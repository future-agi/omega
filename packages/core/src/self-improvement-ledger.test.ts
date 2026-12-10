import { describe, expect, it } from "vitest";
import {
  createSelfImprovementLedger,
  developmentStage,
  SelfImprovementLedger,
} from "./self-improvement-ledger.js";

function seeded() {
  // deterministic clock so atIso is reproducible
  let t = 0;
  const ledger = createSelfImprovementLedger({ clock: () => `t-${t++}` });
  // a tool improvement, a memory improvement, a code/harness improvement — cross-component awareness
  ledger.record({ component: "tool", target: "matchGlob", change: "RSI-built", metric: "robustness", before: 0, after: 1 });
  ledger.record({ component: "memory", target: "consolidation", change: "rest-cycle", metric: "recall", before: 0.6, after: 0.8 });
  ledger.record({ component: "harness", target: "tb-network-leak", change: "prune nets", metric: "trial-completion", before: 0.6, after: 1 });
  return ledger;
}

describe("SelfImprovementLedger (cross-component improvement awareness)", () => {
  it("records improvements across tool/memory/code components and summarizes per component", () => {
    const s = seeded().summary();
    const byComp = Object.fromEntries(s.map((x) => [x.component, x]));
    expect(byComp.tool?.improvements).toBe(1);
    expect(byComp.memory?.netDelta).toBeCloseTo(0.2);
    expect(byComp.harness?.netDelta).toBeCloseTo(0.4);
    // components never improved don't appear
    expect(byComp.eval).toBeUndefined();
  });

  it("trajectory + netDelta show whether a target trends up over time", () => {
    const l = createSelfImprovementLedger({ clock: () => "x" });
    l.record({ component: "tool", target: "parser", change: "v1", metric: "accuracy", before: 0.4, after: 0.6 });
    l.record({ component: "tool", target: "parser", change: "v2", metric: "accuracy", before: 0.6, after: 0.9 });
    expect(l.trajectory("parser").map((p) => p.value)).toEqual([0.6, 0.9]);
    expect(l.netDelta("parser")).toBeCloseTo(0.5); // latest after (0.9) - earliest before (0.4)
  });

  it("detects regressions (the cultural ratchet slipping)", () => {
    const l = createSelfImprovementLedger({ clock: () => "x" });
    l.record({ component: "agent", target: "planner", change: "a", metric: "score", before: 0.5, after: 0.9 });
    l.record({ component: "agent", target: "planner", change: "b (regressed)", metric: "score", before: 0.9, after: 0.7 });
    const r = l.regressions();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ target: "planner", from: 0.9, to: 0.7 });
  });

  it("improvementTargets ranks worst-first (deliberate practice) with Dreyfus stages", () => {
    const l = createSelfImprovementLedger({ clock: () => "x" });
    l.record({ component: "tool", target: "weak", change: "", metric: "m", before: 0, after: 0.3 });
    l.record({ component: "tool", target: "ok", change: "", metric: "m", before: 0, after: 0.9 });
    l.record({ component: "tool", target: "done", change: "", metric: "m", before: 0, after: 1 });
    const t = l.improvementTargets();
    expect(t[0]?.target).toBe("weak"); // lowest metric first
    expect(t[0]?.stage).toBe("novice");
    const done = t.find((x) => x.target === "done");
    expect(done?.stage).toBe("proficient"); // 1.0 but only one rep → not yet expert
  });

  it("developmentStage follows skill-acquisition (mastery + practice → expert)", () => {
    expect(developmentStage(0.3, 1)).toBe("novice");
    expect(developmentStage(0.7, 1)).toBe("advanced-beginner");
    expect(developmentStage(0.9, 2)).toBe("competent");
    expect(developmentStage(1, 1)).toBe("proficient");
    expect(developmentStage(1, 3)).toBe("expert"); // mastery AND repeated practice
  });

  it("persists awareness across runs via toJSON/fromJSON (the ratchet)", () => {
    const json = seeded().toJSON();
    const restored = SelfImprovementLedger.fromJSON(json);
    expect(restored.history()).toHaveLength(3);
    expect(restored.summary().length).toBe(3);
    // fail-soft on garbage
    expect(SelfImprovementLedger.fromJSON(null).history()).toEqual([]);
  });

  it("is fail-soft on odd input, never throws", () => {
    const l = createSelfImprovementLedger({ clock: () => "x" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e = l.record({ component: "bogus" as any, target: "t", change: "", metric: "m", before: "x" as any, after: NaN as any });
    expect(e.component).toBe("code"); // unknown component coerced
    expect(e.before).toBe(0); // bad number coerced
    expect(e.after).toBe(0);
  });
});
