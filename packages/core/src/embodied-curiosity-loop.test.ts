import { describe, expect, it } from "vitest";
import {
  OMEGA_EMBODIED_CURIOSITY_LOOP_PROTOCOL,
  OMEGA_CURIOSITY_PROTOCOL,
  detectStall,
  proposeExploration,
  scoreInformationGain,
  type EmbodiedProgressSignal,
  type EmbodiedExplorationState,
  type EmbodiedSubgoalCandidate
} from "./embodied-curiosity-loop.js";

/**
 * Embodied Curiosity Loop (`omega-embodied-curiosity-loop/v0`).
 *
 * FALSIFIABLE tests against four load-bearing claims:
 *   (1) STALL: after N turns with no new info, detectStall returns true; false while making progress.
 *   (2) EXPLORATION: when stalled, proposeExploration returns the highest expected-learning-progress
 *       subgoal first (ordering asserted; ranking delegated to the real curiosity organ).
 *   (3) NOISY-TV (negative): an unlearnable/high-noise option is DEPRIORITIZED vs a reducible-frontier
 *       one — the loop must NOT chase raw novelty.
 *   (4) DETERMINISM: same state -> identical proposal (toEqual).
 *
 * Everything is deterministic — no wall-clock, no random, injected `at`.
 */

const AT = "2026-01-01T00:00:00.000Z";

// ---------------------------------------------------------------------------
// Canonical signal fixtures
// ---------------------------------------------------------------------------

/** A progress signal that produced useful new information — NOT a stall candidate. */
const progressMade: EmbodiedProgressSignal = {
  topic: "kubernetes-dns",
  newInformationGained: 0.6,
  predictionError: 0.4,
  priorError: 0.8,
  confidence: 0.5,
  novelty: 0.5,
  capability: "networking"
};

/** A progress signal with no new information (same error re-observed). Stall candidate. */
const noProgress: EmbodiedProgressSignal = {
  topic: "kubernetes-dns",
  newInformationGained: 0.0,
  predictionError: 0.8,
  priorError: 0.8, // flat error → no learning progress
  confidence: 0.3,
  novelty: 0.1,
  capability: "networking"
};

/** A reducible-frontier subgoal: high error NOW but was higher before → positive learning progress. */
const reducibleSubgoal: EmbodiedSubgoalCandidate = {
  topic: "rollout-strategy",
  description: "Explore canary rollout to reduce deployment uncertainty",
  predictionError: 0.5,
  priorError: 0.9, // significant learning progress
  confidence: 0.3,
  novelty: 0.7,
  knowledgeFraction: 0.4, // mid-band competence → high frontier weight
  capability: "deploy",
  evidenceRefs: ["run-1", "run-2"]
};

/** A noisy-TV subgoal: max error, max novelty, but error NEVER FALLS. No learning progress. */
const noisyTvSubgoal: EmbodiedSubgoalCandidate = {
  topic: "random-log-noise",
  description: "Try to interpret unpredictable random log output",
  predictionError: 1.0,
  priorError: 1.0, // error flat → learning progress = 0 → score = 0
  confidence: 0.05,
  novelty: 1.0, // raw novelty is MAX — a naive ranker would pick this first
  knowledgeFraction: 0.5
};

// ---------------------------------------------------------------------------
// (1) STALL detection
// ---------------------------------------------------------------------------

describe("detectStall", () => {
  it("(1a) STALL: returns true after N consecutive no-progress turns (default window = 3)", () => {
    const signals: EmbodiedProgressSignal[] = [noProgress, noProgress, noProgress];
    expect(detectStall(signals)).toBe(true);
  });

  it("(1b) NEGATIVE: returns false while progress is being made", () => {
    const signals: EmbodiedProgressSignal[] = [progressMade, progressMade, progressMade];
    expect(detectStall(signals)).toBe(false);
  });

  it("(1c) NEGATIVE: single progress turn in window breaks the stall", () => {
    // Two no-progress turns followed by one good turn — the tail is good, not stalled.
    const signals: EmbodiedProgressSignal[] = [noProgress, noProgress, progressMade];
    expect(detectStall(signals)).toBe(false);
  });

  it("(1d) NEGATIVE: insufficient history (fewer signals than window size) returns false", () => {
    expect(detectStall([noProgress, noProgress])).toBe(false);
    expect(detectStall([])).toBe(false);
  });

  it("(1e) respects custom stallWindowTurns", () => {
    // Window of 2: two no-progress turns is enough.
    expect(detectStall([noProgress, noProgress], { stallWindowTurns: 2 })).toBe(true);
    // Window of 4: three no-progress turns is NOT enough.
    expect(detectStall([noProgress, noProgress, noProgress], { stallWindowTurns: 4 })).toBe(false);
  });

  it("(1f) a learning-progress-zero signal (flat error) triggers stall even with non-zero newInformationGained", () => {
    // The secondary criterion: error is flat (no learning progress) even though the agent
    // reported a small amount of new information gained.
    const flatErrorSignal: EmbodiedProgressSignal = {
      topic: "flaky-test",
      newInformationGained: 0.15, // above default 0.1 threshold — primary criterion would pass
      predictionError: 0.8,
      priorError: 0.8 // but learning progress is ZERO — secondary criterion fires
    };
    // NOTE: primary threshold is 0.1; 0.15 > 0.1 so primary does NOT fire. Secondary fires.
    expect(detectStall([flatErrorSignal, flatErrorSignal, flatErrorSignal])).toBe(true);
  });

  it("(1g) a progress signal clears the tail even with earlier stall signals (only tail matters)", () => {
    // History: [stall, stall, progress, stall, stall] — tail of 3 = [progress, stall, stall]
    // Not all three are stall, so no stall declared.
    const history: EmbodiedProgressSignal[] = [
      noProgress, noProgress, progressMade, noProgress, noProgress
    ];
    expect(detectStall(history)).toBe(false);
  });

  it("(1h) noProgressThreshold config: a signal with newInformationGained just above threshold is NOT a stall", () => {
    const almostGoodSignal: EmbodiedProgressSignal = {
      topic: "t",
      newInformationGained: 0.25 // above custom threshold of 0.2
    };
    expect(
      detectStall(
        [almostGoodSignal, almostGoodSignal, almostGoodSignal],
        { noProgressThreshold: 0.2 }
      )
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (2) EXPLORATION — ranked by expected learning progress
// ---------------------------------------------------------------------------

describe("proposeExploration", () => {
  it("(2a) returns a proposal with the reducible-frontier subgoal ranked first", () => {
    const state: EmbodiedExplorationState = {
      recentSignals: [noProgress, noProgress, noProgress],
      candidateSubgoals: [noisyTvSubgoal, reducibleSubgoal], // noisy-TV listed first (naive order)
      at: AT
    };

    const proposal = proposeExploration(state);

    expect(proposal.protocol).toBe(OMEGA_EMBODIED_CURIOSITY_LOOP_PROTOCOL);
    expect(proposal.hasReducibleFrontier).toBe(true);
    expect(proposal.rankedGoals.length).toBeGreaterThan(0);

    // The reducible-frontier subgoal must come FIRST (not the noisy-TV even though it has max novelty).
    const topGoal = proposal.rankedGoals[0]!;
    expect(topGoal.topic).toBe("rollout-strategy");
    expect(topGoal.informationGain).toBeGreaterThan(0.1);
    expect(topGoal.protocol).toBe(OMEGA_CURIOSITY_PROTOCOL);
  });

  it("(2b) ORDERING asserted: reducible subgoal's informationGain > noisy-TV's informationGain", () => {
    const state: EmbodiedExplorationState = {
      recentSignals: [],
      candidateSubgoals: [reducibleSubgoal, noisyTvSubgoal],
      at: AT
    };

    const proposal = proposeExploration(state);

    // The noisy-TV subgoal should produce zero or near-zero information gain from the curiosity organ.
    const reducibleGoal = proposal.rankedGoals.find((g) => g.topic === "rollout-strategy");
    const noisyGoal = proposal.rankedGoals.find((g) => g.topic === "random-log-noise");

    expect(reducibleGoal).toBeDefined();
    expect(reducibleGoal!.informationGain).toBeGreaterThan(0.1);

    // The noisy-TV goal must NOT appear in ranked goals (its score is 0, below the minInformationGain floor).
    expect(noisyGoal).toBeUndefined();
  });

  it("(2c) falls back to recentSignals when no candidateSubgoals provided", () => {
    // Use a reducible signal from recent history so the curiosity organ has something to rank.
    const reducibleProgressSignal: EmbodiedProgressSignal = {
      topic: "service-mesh",
      newInformationGained: 0.0,
      predictionError: 0.5,
      priorError: 0.9, // good learning progress
      confidence: 0.3,
      novelty: 0.7,
      knowledgeFraction: 0.4,
      capability: "mesh"
    };

    const state: EmbodiedExplorationState = {
      recentSignals: [reducibleProgressSignal, reducibleProgressSignal, reducibleProgressSignal],
      at: AT
      // No candidateSubgoals — should fall back to recentSignals
    };

    const proposal = proposeExploration(state);

    expect(proposal.detectedGaps.length).toBeGreaterThan(0);
    expect(proposal.rankedGoals.length).toBeGreaterThan(0);
    expect(proposal.rankedGoals[0]!.topic).toBe("service-mesh");
  });

  it("(2d) hasReducibleFrontier is false when all subgoals are unlearnable/noisy", () => {
    const state: EmbodiedExplorationState = {
      recentSignals: [],
      candidateSubgoals: [noisyTvSubgoal], // only the noisy-TV; score = 0
      at: AT
    };

    const proposal = proposeExploration(state);

    expect(proposal.hasReducibleFrontier).toBe(false);
    expect(proposal.rankedGoals).toHaveLength(0);
    // The gap is still DETECTED (visible/auditable) even though it scores 0.
    expect(proposal.detectedGaps.length).toBeGreaterThan(0);
  });

  it("(2e) explicitly aleatoric subgoal is deprioritized (curiosity organ marks it, scores it 0)", () => {
    const aleatoricSubgoal: EmbodiedSubgoalCandidate = {
      topic: "dice-roll-prediction",
      description: "Try to predict random dice rolls",
      predictionError: 0.5,
      priorError: 0.9, // learning progress would be positive...
      confidence: 0.2,
      novelty: 0.8,
      knowledgeFraction: 0.5,
      aleatoric: true // ...but it is irreducible, so curiosity must decline it
    };

    const state: EmbodiedExplorationState = {
      recentSignals: [],
      candidateSubgoals: [aleatoricSubgoal, reducibleSubgoal],
      at: AT
    };

    const proposal = proposeExploration(state);

    // Reducible subgoal should be in the ranked goals; aleatoric should not.
    const aleatoricGoal = proposal.rankedGoals.find((g) => g.topic === "dice-roll-prediction");
    expect(aleatoricGoal).toBeUndefined();

    const reducibleGoal = proposal.rankedGoals.find((g) => g.topic === "rollout-strategy");
    expect(reducibleGoal).toBeDefined();
    expect(reducibleGoal!.informationGain).toBeGreaterThan(0.1);

    // The aleatoric gap is still detected (visible) but not proposed.
    const aleatoricGap = proposal.detectedGaps.find((g) => g.topic === "dice-roll-prediction");
    expect(aleatoricGap).toBeDefined();
    expect(aleatoricGap!.aleatoric).toBe(true);
  });

  it("(2f) protocol constants are correct", () => {
    expect(OMEGA_EMBODIED_CURIOSITY_LOOP_PROTOCOL).toBe("omega-embodied-curiosity-loop/v0");
    expect(OMEGA_CURIOSITY_PROTOCOL).toBe("omega-curiosity/v0");
  });
});

// ---------------------------------------------------------------------------
// (3) NOISY-TV: negative test — unlearnable option DEPRIORITIZED vs reducible frontier
// ---------------------------------------------------------------------------

describe("noisy-TV guard (negative)", () => {
  it("(3a) CORE NEGATIVE: noisy-TV subgoal scores 0, reducible frontier scores > 0.1 (organ ranking)", () => {
    // This is the KEY falsifiable assertion: the loop must NOT rank the noisy-TV subgoal over the
    // reducible frontier just because its raw novelty and error are higher.

    const state: EmbodiedExplorationState = {
      recentSignals: [],
      candidateSubgoals: [
        noisyTvSubgoal,    // max novelty=1.0, max error=1.0, flat error → learning progress=0
        reducibleSubgoal   // moderate novelty, falling error → positive learning progress
      ],
      at: AT
    };

    const proposal = proposeExploration(state);

    // The noisy-TV goal must NOT appear in ranked goals at all.
    const noisyGoal = proposal.rankedGoals.find((g) => g.topic === "random-log-noise");
    expect(noisyGoal).toBeUndefined();

    // The reducible-frontier goal MUST appear and rank first.
    const topGoal = proposal.rankedGoals[0];
    expect(topGoal).toBeDefined();
    expect(topGoal!.topic).toBe("rollout-strategy");
    expect(topGoal!.informationGain).toBeGreaterThan(0.1);
  });

  it("(3b) scoreInformationGain directly: noisy-TV gap scores exactly 0", () => {
    // Use the re-exported scorer to verify the organ's scoring for a noisy-TV gap directly.
    // This validates that the loop composes the real curiosity organ's math, not a reimplementation.
    const noisyGap = {
      gapId: "cur-gap-noisy",
      kind: "high_surprise" as const,
      topic: "random-log-noise",
      competence: 0.5,
      error: 1.0,
      learningProgress: 0, // priorError == error → no progress
      novelty: 1.0,
      aleatoric: false,
      evidenceRefs: [] as string[],
      detail: "flat error, max novelty"
    };

    expect(scoreInformationGain(noisyGap)).toBe(0);
  });

  it("(3c) scoreInformationGain: reducible-frontier gap scores significantly above 0", () => {
    const reducibleGap = {
      gapId: "cur-gap-reducible",
      kind: "high_surprise" as const,
      topic: "rollout-strategy",
      competence: 0.4, // mid-band — high frontier weight
      error: 0.5,
      learningProgress: 0.4, // error fell significantly
      novelty: 0.7,
      aleatoric: false,
      evidenceRefs: [] as string[],
      detail: "error fell 0.9->0.5"
    };

    expect(scoreInformationGain(reducibleGap)).toBeGreaterThan(0.1);
  });

  it("(3d) even a less-novel reducible frontier outranks a max-novelty noisy-TV", () => {
    // This is the explicit falsifier for raw-novelty-chasing: the reducible subgoal has lower
    // novelty (0.3) than the noisy-TV (1.0), but still ranks higher because learning progress > 0.
    const lowNoveltyReducible: EmbodiedSubgoalCandidate = {
      topic: "config-parsing",
      description: "Parse and understand config format",
      predictionError: 0.5,
      priorError: 0.85, // good learning progress
      confidence: 0.4,
      novelty: 0.3, // LOW novelty — a raw-novelty ranker would deprioritize this
      knowledgeFraction: 0.5,
      capability: "config"
    };

    const state: EmbodiedExplorationState = {
      recentSignals: [],
      candidateSubgoals: [noisyTvSubgoal, lowNoveltyReducible],
      at: AT
    };

    const proposal = proposeExploration(state);

    // The low-novelty reducible subgoal must appear and rank above the noisy-TV.
    const noisyGoal = proposal.rankedGoals.find((g) => g.topic === "random-log-noise");
    const reducibleGoal = proposal.rankedGoals.find((g) => g.topic === "config-parsing");

    expect(noisyGoal).toBeUndefined();
    expect(reducibleGoal).toBeDefined();
    expect(reducibleGoal!.informationGain).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// (4) DETERMINISM: same state -> identical proposal
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("(4a) same state + same at yields byte-identical proposals (toEqual)", () => {
    const state: EmbodiedExplorationState = {
      recentSignals: [noProgress, noProgress, noProgress],
      candidateSubgoals: [reducibleSubgoal, noisyTvSubgoal],
      at: AT
    };

    const p1 = proposeExploration(state);
    const p2 = proposeExploration(state);

    expect(p1).toEqual(p2);
  });

  it("(4b) detectStall is deterministic: same signals yield same result", () => {
    const signals = [noProgress, noProgress, noProgress];
    expect(detectStall(signals)).toBe(detectStall(signals));
    expect(detectStall(signals)).toBe(true);
  });

  it("(4c) different states yield different proposals", () => {
    const stallState: EmbodiedExplorationState = {
      recentSignals: [],
      candidateSubgoals: [reducibleSubgoal],
      at: AT
    };

    const noisyState: EmbodiedExplorationState = {
      recentSignals: [],
      candidateSubgoals: [noisyTvSubgoal],
      at: AT
    };

    const p1 = proposeExploration(stallState);
    const p2 = proposeExploration(noisyState);

    // p1 has ranked goals, p2 does not.
    expect(p1.hasReducibleFrontier).toBe(true);
    expect(p2.hasReducibleFrontier).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DEFAULT-OFF posture
// ---------------------------------------------------------------------------

describe("DEFAULT-OFF posture", () => {
  it("empty signal list produces no gaps and no goals", () => {
    const proposal = proposeExploration({ recentSignals: [], at: AT });
    expect(proposal.detectedGaps).toHaveLength(0);
    expect(proposal.rankedGoals).toHaveLength(0);
    expect(proposal.hasReducibleFrontier).toBe(false);
  });

  it("detectStall with empty signals always returns false (not enough history)", () => {
    expect(detectStall([])).toBe(false);
  });

  it("candidateSubgoals overrides recentSignals when both provided", () => {
    // recentSignals has a reducible topic; candidateSubgoals has only noisy-TV.
    // The candidateSubgoals should win (explicit beats implicit).
    const state: EmbodiedExplorationState = {
      recentSignals: [
        {
          topic: "service-mesh",
          newInformationGained: 0.0,
          predictionError: 0.5,
          priorError: 0.9,
          confidence: 0.3,
          novelty: 0.7,
          knowledgeFraction: 0.4
        }
      ],
      candidateSubgoals: [noisyTvSubgoal],
      at: AT
    };

    const proposal = proposeExploration(state);

    // Only noisy-TV available from candidateSubgoals → no reducible frontier.
    expect(proposal.hasReducibleFrontier).toBe(false);

    // service-mesh should NOT appear (it came from recentSignals, which was overridden).
    expect(proposal.rankedGoals.find((g) => g.topic === "service-mesh")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Integration: detectStall + proposeExploration together
// ---------------------------------------------------------------------------

describe("stall + propose integration", () => {
  it("full loop: stall detected then exploration proposes the reducible frontier first", () => {
    const turnHistory: EmbodiedProgressSignal[] = [
      progressMade,
      progressMade,
      noProgress,
      noProgress,
      noProgress // stall window = 3
    ];

    // Step 1: detect stall.
    const stalled = detectStall(turnHistory);
    expect(stalled).toBe(true);

    // Step 2: propose exploration.
    const proposal = proposeExploration({
      recentSignals: turnHistory,
      candidateSubgoals: [reducibleSubgoal, noisyTvSubgoal],
      at: AT
    });

    expect(proposal.hasReducibleFrontier).toBe(true);
    expect(proposal.rankedGoals[0]!.topic).toBe("rollout-strategy");
    expect(proposal.rankedGoals.find((g) => g.topic === "random-log-noise")).toBeUndefined();
  });
});
