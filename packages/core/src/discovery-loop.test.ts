import { describe, expect, it } from "vitest";
import {
  DISCOVERY_LOOP_DEFAULT_ENABLED,
  OMEGA_DISCOVERY_LOOP_PROTOCOL,
  hasDiscovery,
  isDiscoveryActionProposal,
  isDiscoveryProposal,
  runDiscoveryLoop,
  type DiscoveryLoopState
} from "./discovery-loop.js";
import type { CuriosityExperienceSignal } from "./curiosity.js";
import type { ImaginationKnowledgeItem } from "./imagination.js";
import type { ExperimentVariant, ExperimentVariantResult, VariantEvaluator } from "./experiment.js";

const AT = "2026-06-13T00:00:00.000Z";

/**
 * A signal that produces a learning-worthy gap: a high-surprise observation whose error is FALLING
 * (priorError > predictionError ⇒ learning progress > 0), at mid-band competence so the Oudeyer
 * frontier weight is high. This clears the curiosity information-gain threshold.
 */
const LEARNABLE_SIGNAL: CuriosityExperienceSignal = {
  topic: "retry-backoff-strategy",
  confidence: 0.5,
  predictionError: 0.4,
  priorError: 0.9, // error fell 0.9 -> 0.4 ⇒ reducible, high learning progress
  novelty: 0.7,
  knowledgeFraction: 0.5, // mid-band ⇒ high frontier weight
  capability: "resilience"
};

/** A knowledge base across two domains so imagination can fire combination + analogy + counterfactual. */
const KNOWLEDGE: readonly ImaginationKnowledgeItem[] = [
  {
    id: "k-bio",
    content: "Biological systems recover from failure by redundant parallel pathways that degrade gracefully.",
    domain: "biology",
    assumptions: ["failures are independent"]
  },
  {
    id: "k-net",
    content: "Network retries use exponential backoff to avoid synchronized retry storms under load.",
    domain: "networking"
  }
];

/** A deterministic evaluator: scores a variant by the length of its conjecture text (stable, pure). */
const deterministicEvaluator: VariantEvaluator = (variant: ExperimentVariant): ExperimentVariantResult => {
  const text = String((variant.descriptor as { conjectureText?: unknown }).conjectureText ?? "");
  return { variant, score: text.length, passed: true, notes: "len-score" };
};

/** A baseline whose evaluated score is 1 — easily beaten by any non-trivial conjecture text. */
const LOW_BASELINE: ExperimentVariant = { id: "baseline-v0", descriptor: { conjectureText: "x" } };

const FRONTIER_REFERENCE_SIGNAL: CuriosityExperienceSignal = {
  topic: "cache-stampede-mitigation",
  confidence: 0.62,
  predictionError: 0.35,
  priorError: 0.85, // reducible frontier: error is falling
  novelty: 0.5,
  knowledgeFraction: 0.5, // mid-band frontier
  unresolvedReference: "retry-jitter-schedule",
  capability: "resilience"
};

function baseState(over: Partial<DiscoveryLoopState> = {}): DiscoveryLoopState {
  return {
    signals: [LEARNABLE_SIGNAL],
    knowledge: KNOWLEDGE,
    evaluator: deterministicEvaluator,
    enabled: true,
    baseline: LOW_BASELINE,
    at: AT,
    maxConjectures: 6,
    ...over
  };
}

describe("runDiscoveryLoop — default-OFF", () => {
  it("DISCOVERY_LOOP_DEFAULT_ENABLED is false", () => {
    expect(DISCOVERY_LOOP_DEFAULT_ENABLED).toBe(false);
  });

  it("runs nothing and returns 'disabled' when not enabled (no enabled flag at all)", async () => {
    let evaluatorCalled = false;
    const spyEvaluator: VariantEvaluator = (v) => {
      evaluatorCalled = true;
      return { variant: v, score: 1, passed: true };
    };
    const result = await runDiscoveryLoop({
      signals: [LEARNABLE_SIGNAL],
      knowledge: KNOWLEDGE,
      evaluator: spyEvaluator,
      at: AT
      // enabled omitted ⇒ default-OFF
    });
    expect(result.outcome).toBe("disabled");
    expect(result.proposal).toBeUndefined();
    expect(result.gap).toBeUndefined();
    expect(result.conjectures).toHaveLength(0);
    expect(result.variants).toHaveLength(0);
    expect(evaluatorCalled).toBe(false); // no organ ran
  });

  it("explicit enabled:false is also a no-op", async () => {
    const result = await runDiscoveryLoop(baseState({ enabled: false }));
    expect(result.outcome).toBe("disabled");
    expect(result.proposal).toBeUndefined();
  });
});

describe("runDiscoveryLoop — full arc: gap → conjectures → variants → winner → discovery", () => {
  it("a gap yields conjectures, conjectures yield experiment variants, and a winner becomes a reversible proposal", async () => {
    const result = await runDiscoveryLoop(baseState());

    expect(result.protocol).toBe(OMEGA_DISCOVERY_LOOP_PROTOCOL);
    expect(result.outcome).toBe("discovered");

    // 1. curiosity selected a gap (the WHICH).
    expect(result.gap).toBeDefined();
    expect(result.gap?.topic).toBe("retry-backoff-strategy");
    expect(result.gap?.learningProgress).toBeGreaterThan(0); // reducible, not noisy-TV
    expect(result.goal).toBeTruthy();

    // 2. imagination produced conjectures (the WHAT-IF).
    expect(result.conjectures.length).toBeGreaterThan(0);
    for (const c of result.conjectures) {
      expect(c.status).toBe("conjecture");
    }

    // 3. each conjecture became an experiment variant (1:1 bridge).
    expect(result.variants.length).toBe(result.conjectures.length);
    const variantIds = new Set(result.variants.map((v) => v.id));
    for (const c of result.conjectures) {
      expect(variantIds.has(c.conjectureId)).toBe(true);
    }
    expect(result.variantResults.length).toBe(result.variants.length);

    // 4. a winner was selected and promoted to a reversible discovery proposal (retention).
    expect(result.winnerId).toBeDefined();
    expect(hasDiscovery(result)).toBe(true);
    const proposal = result.proposal!;
    expect(isDiscoveryProposal(proposal)).toBe(true);
    expect(proposal.applied).toBe(false); // reversible, never auto-applied
    expect(proposal.rollbackRef).toBe(LOW_BASELINE.id); // can revert
    expect(proposal.improvement).toBeGreaterThan(0);
    expect(proposal.gapId).toBe(result.gap?.gapId);
    expect(isDiscoveryActionProposal(result.action)).toBe(true);
    expect(proposal.action).toEqual(result.action);
    expect(result.action?.target).toBe(result.gap?.topic);
    expect(result.action?.experimentVariantId).toBe(result.winnerId);
    // winning conjecture id is traceable end-to-end
    expect(result.conjectures.some((c) => c.conjectureId === proposal.conjectureId)).toBe(true);
    expect(proposal.conjectureId).toBe(result.winnerId);
  });

  it("the winning variant is the highest-scoring one (longest conjecture text under the len evaluator)", async () => {
    const result = await runDiscoveryLoop(baseState());
    const scored = result.variantResults
      .slice()
      .sort((a, b) => b.score - a.score || (a.variant.id < b.variant.id ? -1 : 1));
    expect(result.winnerId).toBe(scored[0]!.variant.id);
  });
});

describe("runDiscoveryLoop — concrete action proposal", () => {
  it("EXECUTES the loop and emits a specific probe action targeting the real reducible frontier gap", async () => {
    const result = await runDiscoveryLoop(
      baseState({
        signals: [FRONTIER_REFERENCE_SIGNAL],
        detectOptions: { kinds: ["unresolved_reference"] }
      })
    );

    expect(result.outcome).toBe("discovered");
    expect(result.gap?.topic).toBe("cache-stampede-mitigation");
    expect(result.gap?.kind).toBe("unresolved_reference");
    expect(result.gap?.learningProgress).toBeGreaterThan(0);

    const action = result.action;
    expect(isDiscoveryActionProposal(action)).toBe(true);
    expect(action?.kind).toBe("probe");
    expect(action?.target).toBe("cache-stampede-mitigation");
    expect(action?.targetGapId).toBe(result.gap?.gapId);
    expect(action?.targetGapKind).toBe("unresolved_reference");
    expect(action?.question).toContain("cache-stampede-mitigation");
    expect(action?.question).toContain("resolve");
    expect(action?.expectedLearningProgress).toBeGreaterThan(0);
    expect(action?.experimentVariantId).toBe(result.winnerId);
    expect(action?.conjectureId).toBe(result.proposal?.conjectureId);
    expect(action?.rationale).toContain("cache-stampede-mitigation");
    expect(action?.rationale).toContain(result.winnerId as string);

    const payload = action!.payload as Record<string, unknown>;
    const payloadAction = payload["action"] as Record<string, unknown>;
    const payloadGap = payload["gap"] as Record<string, unknown>;
    const payloadExperiment = payload["experiment"] as Record<string, unknown>;
    expect(payloadAction["kind"]).toBe("probe");
    expect(payloadAction["target"]).toBe("cache-stampede-mitigation");
    expect(payloadGap["id"]).toBe(result.gap?.gapId);
    expect(payloadGap["topic"]).toBe("cache-stampede-mitigation");
    expect(payloadExperiment["variantId"]).toBe(result.winnerId);
  });

  it("EXECUTES noisy-TV-only input and emits no actionable proposal or experiment", async () => {
    let evaluatorCalls = 0;
    const noisyEvaluator: VariantEvaluator = (variant) => {
      evaluatorCalls += 1;
      return { variant, score: 100, passed: true };
    };
    const noisyTvOnly: CuriosityExperienceSignal = {
      topic: "random-static-panel",
      confidence: 0.1,
      predictionError: 0.95,
      priorError: 0.95, // high but flat: no reducible learning progress
      novelty: 1,
      knowledgeFraction: 0.5,
      aleatoric: true
    };

    const result = await runDiscoveryLoop(
      baseState({
        signals: [noisyTvOnly],
        evaluator: noisyEvaluator
      })
    );

    expect(result.outcome).toBe("no_gap");
    expect(result.gap).toBeUndefined();
    expect(result.action).toBeUndefined();
    expect(result.proposal).toBeUndefined();
    expect(result.conjectures).toHaveLength(0);
    expect(result.variants).toHaveLength(0);
    expect(evaluatorCalls).toBe(0);
  });
});

describe("runDiscoveryLoop — no gap yields nothing", () => {
  it("no learning-worthy signal ⇒ outcome 'no_gap', no conjectures, no proposal, evaluator never called", async () => {
    let evaluatorCalled = false;
    const spyEvaluator: VariantEvaluator = (v) => {
      evaluatorCalled = true;
      return { variant: v, score: 1, passed: true };
    };
    // A confident, low-error, low-novelty, already-mastered signal ⇒ no gap clears the threshold.
    const masteredSignal: CuriosityExperienceSignal = {
      topic: "well-known-thing",
      confidence: 0.99,
      predictionError: 0.02,
      priorError: 0.02, // flat ⇒ no learning progress
      novelty: 0.0,
      knowledgeFraction: 0.99
    };
    const result = await runDiscoveryLoop(
      baseState({ signals: [masteredSignal], evaluator: spyEvaluator })
    );
    expect(result.outcome).toBe("no_gap");
    expect(result.gap).toBeUndefined();
    expect(result.goal).toBeUndefined();
    expect(result.conjectures).toHaveLength(0);
    expect(result.variants).toHaveLength(0);
    expect(result.proposal).toBeUndefined();
    expect(hasDiscovery(result)).toBe(false);
    expect(evaluatorCalled).toBe(false);
  });

  it("empty signals ⇒ 'no_gap'", async () => {
    const result = await runDiscoveryLoop(baseState({ signals: [] }));
    expect(result.outcome).toBe("no_gap");
    expect(result.proposal).toBeUndefined();
  });

  it("an aleatoric (irreducible) gap scores 0 ⇒ 'no_gap' (noisy-TV guard composed through)", async () => {
    const noisyTv: CuriosityExperienceSignal = {
      topic: "random-coinflip",
      confidence: 0.3,
      predictionError: 0.9,
      priorError: 0.95,
      novelty: 0.9,
      knowledgeFraction: 0.5,
      aleatoric: true // irreducible ⇒ information gain forced to 0
    };
    const result = await runDiscoveryLoop(baseState({ signals: [noisyTv] }));
    expect(result.outcome).toBe("no_gap");
    expect(result.action).toBeUndefined();
    expect(result.proposal).toBeUndefined();
  });
});

describe("runDiscoveryLoop — no winner / no conjecture branches", () => {
  it("a gap with no knowledge base ⇒ 'no_conjecture' (gap found, nothing to imagine about)", async () => {
    const result = await runDiscoveryLoop(baseState({ knowledge: [] }));
    expect(result.outcome).toBe("no_conjecture");
    expect(result.gap).toBeDefined(); // curiosity still found the gap
    expect(result.conjectures).toHaveLength(0);
    expect(result.proposal).toBeUndefined();
  });

  it("a winner that cannot beat the baseline margin ⇒ 'no_winner', no proposal", async () => {
    // Evaluator gives every variant a flat score; with a high baseline margin nothing clears it.
    const flatEvaluator: VariantEvaluator = (v) => ({ variant: v, score: 5, passed: true });
    const result = await runDiscoveryLoop(
      baseState({
        evaluator: flatEvaluator,
        baseline: { id: "base-hi", descriptor: { conjectureText: "irrelevant" } },
        baselineMargin: 1000 // unreachable
      })
    );
    expect(result.outcome).toBe("no_winner");
    expect(result.gap).toBeDefined();
    expect(result.conjectures.length).toBeGreaterThan(0);
    expect(result.variants.length).toBeGreaterThan(0);
    expect(result.winnerId).toBeDefined(); // a winner WAS selected, just not promoted
    expect(result.proposal).toBeUndefined();
    expect(hasDiscovery(result)).toBe(false);
  });
});

describe("runDiscoveryLoop — deterministic", () => {
  it("same state (fixed at + deterministic ports) ⇒ byte-identical proposal across re-runs", async () => {
    const a = await runDiscoveryLoop(baseState());
    const b = await runDiscoveryLoop(baseState());

    expect(a.outcome).toBe("discovered");
    expect(b.outcome).toBe("discovered");
    // proposalId is a stable fingerprint of {gap, winning conjecture}, NOT the runtime experiment id.
    expect(a.proposal?.proposalId).toBe(b.proposal?.proposalId);
    expect(a.winnerId).toBe(b.winnerId);
    expect(a.gap?.gapId).toBe(b.gap?.gapId);
    // the full deterministic surface matches (exclude nothing — createdAt is the injected `at`).
    expect(a.proposal).toEqual(b.proposal);
    expect(a.conjectures).toEqual(b.conjectures);
    expect(a.variants).toEqual(b.variants);
    expect(a.variantResults).toEqual(b.variantResults);
    expect(a.createdAt).toBe(AT);
  });

  it("proposalId is independent of the (non-deterministic) experiment runtime id", async () => {
    // Two runs mint different internal experiment ids, yet the discovery proposalId is identical.
    const a = await runDiscoveryLoop(baseState());
    const b = await runDiscoveryLoop(baseState());
    expect(a.proposal?.proposalId).toMatch(/^disc-[0-9a-f]{16}$/);
    expect(a.proposal?.proposalId).toBe(b.proposal?.proposalId);
  });
});
