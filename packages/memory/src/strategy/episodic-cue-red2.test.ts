import { describe, expect, it } from "vitest";
import type { MemoryRetrievalPolicy } from "../types.js";
import { classifyMemoryQueryShape } from "./classify.js";
import { planMemoryRetrieval } from "./plan.js";

// P3-CORRECTNESS-1: synthetic negative guards, not benchmark/accuracy evidence.
// Expected runtime sequence: base PASS -> previous P3 patch FAIL -> FIX2 PASS.
// Keep classifier and planner cases separately named so a classification assertion cannot
// mask the independent kind-weight / coverage regression. Run each name on the cloud rig.
const ON = { episodicContext: true } as const;
const DURATION = [
  "How long should a meeting last during onboarding?",
  "How long can a workshop last during onboarding?",
  "Does the break last during every review?",
  "What is the last topic during onboarding?",
  "How long did meetings usually last during onboarding?",
  "What did we discuss yesterday? How long should a meeting last during onboarding?"
];
const FUTURE_SESSION = [
  "What should we cover during the last session tomorrow?",
  "What will happen in the last session?",
  "When is the last session next week?",
  "What is planned for the last session?",
  "What did we plan to cover during the last session tomorrow?",
  "What happened to the plan for the last session tomorrow?",
  "What is scheduled during the last session tonight?",
  "What did we decide yesterday? What will happen in the last session?"
];
const SCHEDULING = [
  "What is the time we need for tomorrow's review?",
  "What is the time we need for the review?",
  "Is the time we meet fixed?",
  "Confirm the time we start tomorrow.",
  "What is the time we have for the review?",
  "Set the time we leave for the next session."
];

function expectLegacyClassification(queries: readonly string[]): void {
  for (const text of queries) {
    const baseline = classifyMemoryQueryShape(text);
    const enabled = classifyMemoryQueryShape(text, ON);
    expect(enabled).toStrictEqual(baseline);
    expect(JSON.stringify(enabled)).toBe(JSON.stringify(baseline));
    expect(Object.hasOwn(enabled, "context")).toBe(false);
    expect(enabled.matched.some((cue) => cue.startsWith("episodic-context:"))).toBe(false);
  }
}

function expectLegacyPlan(queries: readonly string[]): void {
  // The no-map policy is essential: a caller override must not conceal an unwanted default boost.
  const policies: readonly MemoryRetrievalPolicy[] = [
    { mode: "hybrid" },
    { mode: "hybrid", kindBoosts: {} },
    { mode: "hybrid", kindBoosts: { semantic: 3 } }
  ];
  for (const text of queries) {
    for (const policy of policies) {
      const baseline = planMemoryRetrieval(text, policy, "auto");
      const enabled = planMemoryRetrieval(text, { ...policy, ...ON }, "auto");
      expect(enabled.policy.kindBoosts).toStrictEqual(baseline.policy.kindBoosts);
      expect(enabled.coverage).toStrictEqual(baseline.coverage);
      expect(Object.hasOwn(enabled, "coverage")).toBe(Object.hasOwn(baseline, "coverage"));
      expect(enabled.classification).toStrictEqual(baseline.classification);
      expect(enabled).toStrictEqual({ ...baseline, policy: { ...baseline.policy, ...ON } });
    }
  }
}

describe("RED2 P3-CORRECTNESS-1 non-episodic compatibility", () => {
  it("RED2 classifier keeps legacy classification for generic during-duration questions", () => {
    expectLegacyClassification(DURATION);
  });

  it("RED2 planner does not activate episodic refinement for generic during-duration questions", () => {
    expectLegacyPlan(DURATION);
  });

  it("RED2 classifier keeps legacy classification for future final sessions", () => {
    expectLegacyClassification(FUTURE_SESSION);
  });

  it("RED2 planner does not activate episodic refinement for future final sessions", () => {
    expectLegacyPlan(FUTURE_SESSION);
  });

  it("RED2 classifier keeps legacy classification for present/future time-we scheduling", () => {
    expectLegacyClassification(SCHEDULING);
  });

  it("RED2 planner does not activate episodic refinement for present/future time-we scheduling", () => {
    expectLegacyPlan(SCHEDULING);
  });
});
