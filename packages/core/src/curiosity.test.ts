import { describe, expect, it } from "vitest";
import {
  CURIOSITY_GAP_KINDS_ALL,
  OMEGA_CURIOSITY_PROTOCOL,
  curiosityGoalsToWeakTaskSeeds,
  detectKnowledgeGaps,
  generateCuriosityGoals,
  intrinsicReward,
  isCuriosityGoal,
  scoreInformationGain
} from "./curiosity.js";
import type {
  CuriosityExperienceSignal,
  CuriosityInformationGainEstimator,
  CuriosityKnowledgeGap
} from "./curiosity.js";

/**
 * Curiosity organ (`omega-curiosity/v0`). These tests are FALSIFIABLE against the load-bearing
 * research claim: curiosity rewards LEARNING PROGRESS (the derivative of error), not raw novelty —
 * so a high-surprise/low-confidence-but-REDUCIBLE gap yields a high-priority goal, an already-mastered
 * area yields none, and an unlearnable/random (noisy-TV) area is DEPRIORITIZED even though its novelty
 * and error are maxed. Everything is deterministic.
 */
describe("curiosity organ", () => {
  const AT = "2026-01-01T00:00:00.000Z";

  // A reducible frontier gap: high error NOW, but error was higher before (learning progress > 0),
  // mid-band competence, low confidence, novel. This is the canonical "worth being curious about".
  const reducibleFrontier: CuriosityExperienceSignal = {
    topic: "kubernetes-rollout",
    confidence: 0.3,
    predictionError: 0.5,
    priorError: 0.9,
    novelty: 0.7,
    knowledgeFraction: 0.5,
    capability: "deploy",
    evidenceRefs: ["run-1"]
  };

  it("exposes a /v0 protocol constant", () => {
    expect(OMEGA_CURIOSITY_PROTOCOL).toBe("omega-curiosity/v0");
    expect(CURIOSITY_GAP_KINDS_ALL).toContain("high_surprise");
  });

  it("FALSIFIABLE: a high-surprise/low-confidence REDUCIBLE signal yields a high-priority curiosity goal", () => {
    const gaps = detectKnowledgeGaps([reducibleFrontier]);
    expect(gaps.length).toBeGreaterThan(0);
    const goals = generateCuriosityGoals(gaps, { at: AT });
    expect(goals.length).toBeGreaterThan(0);
    const top = goals[0]!;
    expect(top.informationGain).toBeGreaterThan(0.1);
    expect(top.status).toBe("proposal");
    expect(top.protocol).toBe(OMEGA_CURIOSITY_PROTOCOL);
    expect(top.evidenceRefs).toContain("run-1");
    expect(isCuriosityGoal(top)).toBe(true);
  });

  it("FALSIFIABLE: an already-mastered area yields NO curiosity goals", () => {
    // High confidence, low error, error already low and not falling, mastered competence, no novelty.
    const mastered: CuriosityExperienceSignal = {
      topic: "string-concat",
      confidence: 0.98,
      predictionError: 0.02,
      priorError: 0.02,
      novelty: 0.0,
      knowledgeFraction: 0.98,
      capability: "basics"
    };
    const gaps = detectKnowledgeGaps([mastered]);
    const goals = generateCuriosityGoals(gaps, { at: AT });
    expect(goals).toHaveLength(0);
  });

  it("FALSIFIABLE: an unlearnable/random (noisy-TV) area is DEPRIORITIZED despite max novelty + max error", () => {
    // The noisy-TV trap: error is MAXED and stays flat (priorError == predictionError ⇒ no progress),
    // novelty is MAXED. Naive novelty/error-chasing would rank this #1; learning-progress ranks it ~0.
    const noisyTv: CuriosityExperienceSignal = {
      topic: "random-static",
      confidence: 0.1,
      predictionError: 1.0,
      priorError: 1.0, // error never falls ⇒ learning progress 0
      novelty: 1.0,
      knowledgeFraction: 0.5
    };
    const gaps = detectKnowledgeGaps([noisyTv]);
    // The gap is still DETECTED (visible/auditable) ...
    expect(gaps.length).toBeGreaterThan(0);
    // ... but every score is ~0, so it produces no goal.
    for (const gap of gaps) {
      expect(scoreInformationGain(gap)).toBe(0);
    }
    const goals = generateCuriosityGoals(gaps, { at: AT });
    expect(goals).toHaveLength(0);
  });

  it("FALSIFIABLE: the reducible frontier OUTRANKS the noisy-TV even though noisy-TV has higher raw novelty+error", () => {
    const noisyTv: CuriosityExperienceSignal = {
      topic: "random-static",
      confidence: 0.05,
      predictionError: 1.0,
      priorError: 1.0,
      novelty: 1.0,
      knowledgeFraction: 0.5
    };
    const gaps = detectKnowledgeGaps([reducibleFrontier, noisyTv]);
    const goals = generateCuriosityGoals(gaps, { at: AT, maxGoals: 10 });
    expect(goals.length).toBeGreaterThan(0);
    // No goal references the noisy topic; the frontier topic wins.
    expect(goals.every((g) => g.topic !== "random-static")).toBe(true);
    expect(goals[0]!.topic).toBe("kubernetes-rollout");
  });

  it("marks an explicitly aleatoric gap and scores it 0 (epistemic vs aleatoric)", () => {
    const aleatoric: CuriosityExperienceSignal = {
      topic: "dice-roll",
      confidence: 0.2,
      predictionError: 0.5,
      priorError: 0.9, // would have learning progress...
      novelty: 0.9,
      knowledgeFraction: 0.5,
      aleatoric: true // ...but it is irreducible, so curiosity must decline it
    };
    const gaps = detectKnowledgeGaps([aleatoric]);
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.every((g) => g.aleatoric)).toBe(true);
    expect(gaps.every((g) => scoreInformationGain(g) === 0)).toBe(true);
    expect(generateCuriosityGoals(gaps, { at: AT })).toHaveLength(0);
  });

  it("detects each typed gap kind from the matching signal", () => {
    const unresolved = detectKnowledgeGaps([{ topic: "t", unresolvedReference: "ref_abc123" }]);
    expect(unresolved.some((g) => g.kind === "unresolved_reference")).toBe(true);

    const novel = detectKnowledgeGaps([{ topic: "t", novelty: 0.9, predictionError: 0.5, priorError: 0.9 }]);
    expect(novel.some((g) => g.kind === "novel_input")).toBe(true);

    const lowConf = detectKnowledgeGaps([{ topic: "t", confidence: 0.2, priorError: 0.9, predictionError: 0.4 }]);
    expect(lowConf.some((g) => g.kind === "low_confidence")).toBe(true);
  });

  it("maps gap kinds to the right goal action", () => {
    const ref = generateCuriosityGoals(
      detectKnowledgeGaps([{ topic: "t", unresolvedReference: "ref_xyz", priorError: 0.9, predictionError: 0.3, novelty: 0.2, knowledgeFraction: 0.5 }]),
      { at: AT }
    );
    expect(ref.find((g) => g.gapKind === "unresolved_reference")?.action).toBe("probe_tool");

    const novel = generateCuriosityGoals(
      detectKnowledgeGaps([{ topic: "t", novelty: 0.9, priorError: 0.9, predictionError: 0.4, knowledgeFraction: 0.5 }]),
      { at: AT }
    );
    expect(novel.find((g) => g.gapKind === "novel_input")?.action).toBe("explore_task");
  });

  it("is DETERMINISTIC: same input + same `at` yields byte-identical goals", () => {
    const gaps1 = detectKnowledgeGaps([reducibleFrontier]);
    const gaps2 = detectKnowledgeGaps([reducibleFrontier]);
    expect(JSON.stringify(gaps1)).toBe(JSON.stringify(gaps2));
    const g1 = generateCuriosityGoals(gaps1, { at: AT });
    const g2 = generateCuriosityGoals(gaps2, { at: AT });
    expect(JSON.stringify(g1)).toBe(JSON.stringify(g2));
  });

  it("respects maxGoals and minInformationGain caps", () => {
    const signals: CuriosityExperienceSignal[] = Array.from({ length: 5 }, (_, i) => ({
      topic: `topic-${i}`,
      confidence: 0.3,
      predictionError: 0.4,
      priorError: 0.9,
      novelty: 0.7,
      knowledgeFraction: 0.5
    }));
    const gaps = detectKnowledgeGaps(signals);
    expect(generateCuriosityGoals(gaps, { at: AT, maxGoals: 2 }).length).toBeLessThanOrEqual(2);
    // An impossibly high gain floor drops everything.
    expect(generateCuriosityGoals(gaps, { at: AT, minInformationGain: 1.01 })).toHaveLength(0);
  });

  it("an injected estimator port can OVERRIDE the heuristic score", () => {
    const gap: CuriosityKnowledgeGap = {
      gapId: "cur-gap-x",
      kind: "high_surprise",
      topic: "t",
      competence: 0.5,
      error: 0.5,
      learningProgress: 0.4,
      novelty: 0.5,
      aleatoric: false,
      evidenceRefs: [],
      detail: "d"
    };
    const baseline = scoreInformationGain(gap);
    const estimator: CuriosityInformationGainEstimator = { estimate: () => 0.99 };
    expect(scoreInformationGain(gap, { estimator })).toBe(0.99);
    expect(scoreInformationGain(gap, { estimator })).not.toBe(baseline);

    // Fail-soft: a throwing/non-finite estimator falls back to the heuristic.
    const broken: CuriosityInformationGainEstimator = {
      estimate: () => {
        throw new Error("boom");
      }
    };
    expect(scoreInformationGain(gap, { estimator: broken })).toBe(baseline);
    const nan: CuriosityInformationGainEstimator = { estimate: () => Number.NaN };
    expect(scoreInformationGain(gap, { estimator: nan })).toBe(baseline);
  });

  describe("intrinsicReward", () => {
    it("rewards the DERIVATIVE: error that fell yields positive reward", () => {
      const r = intrinsicReward({ topic: "t", priorError: 0.9, posteriorError: 0.3, beliefShift: 0.6, novelty: 0.5 });
      expect(r.reward).toBeGreaterThan(0);
      expect(r.learningProgress).toBeCloseTo(0.6, 5);
      expect(r.protocol).toBe(OMEGA_CURIOSITY_PROTOCOL);
    });

    it("FALSIFIABLE noisy-TV: max novelty + max surprise but NO error reduction yields ~0 reward", () => {
      const r = intrinsicReward({ topic: "static", priorError: 1.0, posteriorError: 1.0, beliefShift: 1.0, novelty: 1.0 });
      expect(r.reward).toBe(0);
      expect(r.learningProgress).toBe(0);
    });

    it("aleatoric outcome yields exactly 0 reward even with learning progress", () => {
      const r = intrinsicReward({ topic: "t", priorError: 0.9, posteriorError: 0.2, aleatoric: true });
      expect(r.reward).toBe(0);
      expect(r.aleatoric).toBe(true);
    });

    it("is deterministic", () => {
      const o = { topic: "t", priorError: 0.8, posteriorError: 0.4, beliefShift: 0.5, novelty: 0.3 } as const;
      expect(intrinsicReward(o)).toEqual(intrinsicReward(o));
    });
  });

  it("projects goals into weak-task seeds that the learning loop can bucket by capability", () => {
    const gaps = detectKnowledgeGaps([reducibleFrontier]);
    const goals = generateCuriosityGoals(gaps, { at: AT });
    const seeds = curiosityGoalsToWeakTaskSeeds(goals);
    expect(seeds.length).toBe(goals.length);
    for (const seed of seeds) {
      expect(seed.source).toBe("curiosity");
      expect(seed.capability.length).toBeGreaterThan(0);
      expect(seed.taskInput.length).toBeGreaterThan(0);
      expect(seed.protocol).toBe(OMEGA_CURIOSITY_PROTOCOL);
    }
    // capability falls through from the goal's capability ("deploy" here).
    expect(seeds[0]!.capability).toBe("deploy");
  });

  it("falls back capability to topic when a goal has none", () => {
    const goals = generateCuriosityGoals(
      detectKnowledgeGaps([{ topic: "untagged-topic", confidence: 0.3, priorError: 0.9, predictionError: 0.4, novelty: 0.7, knowledgeFraction: 0.5 }]),
      { at: AT }
    );
    const seeds = curiosityGoalsToWeakTaskSeeds(goals);
    expect(seeds[0]!.capability).toBe("untagged-topic");
  });

  it("DEFAULT-OFF posture: empty signal input yields no gaps and no goals (no behavior unless invoked)", () => {
    expect(detectKnowledgeGaps([])).toHaveLength(0);
    expect(generateCuriosityGoals([], { at: AT })).toHaveLength(0);
    // blank topics are ignored
    expect(detectKnowledgeGaps([{ topic: "   " }])).toHaveLength(0);
  });
});
