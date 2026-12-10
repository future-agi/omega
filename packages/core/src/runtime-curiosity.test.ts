/**
 * Runtime-curiosity adapter tests (`omega-runtime-curiosity/v0`).
 *
 * Every assertion is FALSIFIABLE against the load-bearing adapter claims:
 *   - A genuinely STUCK agent (repeating without progress) eventually earns a
 *     non-null experiment proposal AND a concrete "[CURIOSITY]" hint naming the region.
 *   - A HEALTHY agent (fresh progress) settles into LOWER observedError and does NOT
 *     spam hints — a mastered region is starved (zero hints) where a stuck one nags.
 *   - Determinism: identical options + identical observe sequence → toEqual reward and
 *     identical hint presence on the final turn.
 *   - The world model LEARNS: a region's productivity belief moves toward observed error,
 *     asserted INDIRECTLY through diverging hint/proposal behavior (no test-only getter).
 *   - behaviorEmbeddingFor is deterministic and signature-discriminating.
 *   - Fail-soft: pathological inputs never throw out of observeTurn.
 */

import { describe, expect, it } from "vitest";
import {
  OMEGA_RUNTIME_CURIOSITY_PROTOCOL,
  RuntimeCuriosity,
  behaviorEmbeddingFor,
  BEHAVIOR_EMBEDDING_DIM,
  type RuntimeCuriosityOptions,
  type CuriosityObserveInput
} from "./runtime-curiosity.js";
import type { Hypothesis } from "./intrinsic-curiosity.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function baseOptions(overrides: Partial<RuntimeCuriosityOptions> = {}): RuntimeCuriosityOptions {
  return {
    baseSeed: 7,
    injectedId: () => "exp-fixed",
    ...overrides
  };
}

function stuckTurn(turn: number): CuriosityObserveInput {
  // Same action every turn, no new progress → the fixation regime.
  return { turn, toolSignature: "grep(needle, src/)", progressed: false, repeated: true, toolCount: 5 };
}

function healthyTurn(turn: number): CuriosityObserveInput {
  // Fresh, productive action each turn → the learnable-and-succeeding regime.
  return { turn, toolSignature: "read(plan.md)", progressed: true, repeated: false, toolCount: 5 };
}

// ---------------------------------------------------------------------------
// Protocol identity
// ---------------------------------------------------------------------------

describe("OMEGA_RUNTIME_CURIOSITY_PROTOCOL", () => {
  it("is the pinned v0 protocol string", () => {
    expect(OMEGA_RUNTIME_CURIOSITY_PROTOCOL).toBe("omega-runtime-curiosity/v0");
  });
});

// ---------------------------------------------------------------------------
// Stuck agent → curiosity proposes a different approach
// ---------------------------------------------------------------------------

describe("RuntimeCuriosity — stuck agent proposes exploration", () => {
  it("yields a non-null proposal and a [CURIOSITY] hint naming the stuck region", () => {
    const rc = new RuntimeCuriosity(baseOptions());
    let proposed = false;
    let hintText: string | undefined;
    for (let t = 1; t <= 6; t += 1) {
      const r = rc.observeTurn(stuckTurn(t));
      if (r.proposedExperiment !== null) proposed = true;
      if (r.hint !== undefined) hintText = r.hint;
    }

    // KEY: stuck → curiosity proposes an experiment.
    expect(proposed).toBe(true);
    // KEY: a concrete, actionable hint that names the regionKey.
    expect(hintText).toContain("[CURIOSITY]");
    expect(hintText).toContain("grep(needle, src/)");
  });
});

// ---------------------------------------------------------------------------
// Healthy agent → low error, no hint spam
// ---------------------------------------------------------------------------

describe("RuntimeCuriosity — healthy progress is low-error and quiet", () => {
  it("a healthy turn earns strictly higher learning progress than a stuck turn", () => {
    const healthy = new RuntimeCuriosity(baseOptions());
    const stuck = new RuntimeCuriosity(baseOptions());
    // First observation from the neutral prior (predictedError 0.5): error FALLING
    // (productive, 0.5→0.15) yields positive learning progress, while error RISING
    // into fixation (0.5→0.9) yields zero — the noise-robust LPM signal.
    const healthyFirst = healthy.observeTurn(healthyTurn(1));
    const stuckFirst = stuck.observeTurn(stuckTurn(1));

    // KEY: healthy (falling-error) progress earns strictly higher learning progress.
    expect(healthyFirst.reward.learningProgress).toBeGreaterThan(stuckFirst.reward.learningProgress);
    expect(stuckFirst.reward.learningProgress).toBe(0);
    expect(healthyFirst.reward.learningProgress).toBeGreaterThan(0);
  });

  it("a mastered/healthy region stops hinting while a stuck region keeps nagging", () => {
    const healthy = new RuntimeCuriosity(baseOptions());
    const stuck = new RuntimeCuriosity(baseOptions());
    let healthyHints = 0;
    let stuckHints = 0;
    for (let t = 1; t <= 6; t += 1) {
      if (healthy.observeTurn(healthyTurn(t)).hint !== undefined) healthyHints += 1;
      if (stuck.observeTurn(stuckTurn(t)).hint !== undefined) stuckHints += 1;
    }

    // KEY: the healthy run does NOT spam hints (it goes silent once productive).
    expect(healthyHints).toBe(0);
    // KEY: and the stuck run keeps surfacing them — concrete frequency contrast.
    expect(stuckHints).toBeGreaterThan(healthyHints);
    expect(stuckHints).toBeGreaterThanOrEqual(5);
  });
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe("RuntimeCuriosity — determinism", () => {
  it("two instances with identical options + sequence return toEqual reward + same hint presence", () => {
    const seq: CuriosityObserveInput[] = [
      stuckTurn(1),
      { turn: 2, toolSignature: "ls(/tmp)", progressed: true, repeated: false, toolCount: 5 },
      stuckTurn(3),
      stuckTurn(4),
      { turn: 5, toolSignature: "cat(a.txt)", progressed: false, repeated: false, toolCount: 6 }
    ];

    const a = new RuntimeCuriosity(baseOptions());
    const b = new RuntimeCuriosity(baseOptions());

    let lastA = a.observeTurn(seq[0]!);
    let lastB = b.observeTurn(seq[0]!);
    for (let i = 1; i < seq.length; i += 1) {
      lastA = a.observeTurn(seq[i]!);
      lastB = b.observeTurn(seq[i]!);
    }

    // KEY: identical reward object on the final turn.
    expect(lastA.reward).toEqual(lastB.reward);
    // KEY: identical hint presence (both have one or both have none).
    expect(lastA.hint === undefined).toBe(lastB.hint === undefined);
    expect(lastA.hint).toEqual(lastB.hint);
    expect(lastA.ticks).toBe(lastB.ticks);
    expect(lastA.ticks).toBe(seq.length);
  });
});

// ---------------------------------------------------------------------------
// World model LEARNS (asserted via behavior, not a getter)
// ---------------------------------------------------------------------------

describe("RuntimeCuriosity — the world model learns region productivity", () => {
  it("a region observed as PRODUCTIVE goes quiet; the SAME region observed as STUCK keeps proposing", () => {
    // Same region key, opposite productivity histories → opposite steady-state behavior.
    const productive = new RuntimeCuriosity(baseOptions());
    const unproductive = new RuntimeCuriosity(baseOptions());
    const sig = "compile(project)";

    let lastProductive = productive.observeTurn({ turn: 1, toolSignature: sig, progressed: true, repeated: false, toolCount: 5 });
    let lastUnproductive = unproductive.observeTurn({ turn: 1, toolSignature: sig, progressed: false, repeated: true, toolCount: 5 });
    for (let t = 2; t <= 5; t += 1) {
      lastProductive = productive.observeTurn({ turn: t, toolSignature: sig, progressed: true, repeated: false, toolCount: 5 });
      lastUnproductive = unproductive.observeTurn({ turn: t, toolSignature: sig, progressed: false, repeated: true, toolCount: 5 });
    }

    // KEY: the model that learned this region is PRODUCTIVE proposes nothing at steady state.
    expect(lastProductive.proposedExperiment).toBeNull();
    expect(lastProductive.hint).toBeUndefined();
    // KEY: the model that learned this region is UNPRODUCTIVE keeps proposing exploration.
    expect(lastUnproductive.proposedExperiment).not.toBeNull();
    expect(lastUnproductive.hint).toContain("[CURIOSITY]");
  });
});

// ---------------------------------------------------------------------------
// behaviorEmbeddingFor — deterministic & discriminating
// ---------------------------------------------------------------------------

describe("behaviorEmbeddingFor", () => {
  it("is fixed-length and deterministic for the same signature", () => {
    const a = behaviorEmbeddingFor("grep(needle)");
    const b = behaviorEmbeddingFor("grep(needle)");
    expect(a).toHaveLength(BEHAVIOR_EMBEDDING_DIM);
    // KEY: byte-identical embedding for identical signature.
    expect(a).toEqual(b);
  });

  it("produces DIFFERENT embeddings for different signatures (so novelty is meaningful)", () => {
    const a = behaviorEmbeddingFor("grep(needle)");
    const c = behaviorEmbeddingFor("write(report.md)");
    // KEY: distinct signatures must not collide.
    expect(a).not.toEqual(c);
  });

  it("maps the empty signature to a stable non-zero vector", () => {
    const e1 = behaviorEmbeddingFor("");
    const e2 = behaviorEmbeddingFor("");
    expect(e1).toEqual(e2);
    // KEY: non-degenerate (has a unit component) so cosine novelty is well-defined.
    const magnitude = e1.reduce((s, x) => s + x * x, 0);
    expect(magnitude).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Idle region + ticks counter
// ---------------------------------------------------------------------------

describe("RuntimeCuriosity — idle region and ticks", () => {
  it("maps an empty toolSignature to the 'idle' region and counts ticks", () => {
    const rc = new RuntimeCuriosity(baseOptions());
    const r1 = rc.observeTurn({ turn: 1, toolSignature: "", progressed: false, repeated: true, toolCount: 3 });
    rc.observeTurn({ turn: 2, toolSignature: "", progressed: false, repeated: true, toolCount: 3 });

    // KEY: idle turns route to the "idle" region (selected once it enters the band).
    expect(r1.selectedRegionKey === null || r1.selectedRegionKey === "idle").toBe(true);
    expect(rc.ticks).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Fail-soft robustness
// ---------------------------------------------------------------------------

describe("RuntimeCuriosity — fail-soft", () => {
  it("never throws on pathological inputs (huge / unicode / negative tool count)", () => {
    const rc = new RuntimeCuriosity(baseOptions());
    const huge = "x".repeat(10000);
    expect(() =>
      rc.observeTurn({ turn: 1, toolSignature: huge, progressed: false, repeated: true, toolCount: -3 })
    ).not.toThrow();
    expect(() =>
      rc.observeTurn({ turn: 2, toolSignature: "✓🚀∑(λ)", progressed: true, repeated: false, toolCount: 0 })
    ).not.toThrow();
    const r = rc.observeTurn({ turn: 3, toolSignature: "", progressed: false, repeated: false, toolCount: 0 });
    // KEY: a result is always returned with a well-formed reward total in [0,1].
    expect(r.reward.total).toBeGreaterThanOrEqual(0);
    expect(r.reward.total).toBeLessThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// DEEP: seeded hypotheses Bayesian-update AND lift experiment kind off `observe`
// ---------------------------------------------------------------------------

const SIG = "grep(needle, src/)";

function openHypothesis(overrides: Partial<Hypothesis> = {}): Hypothesis {
  return {
    id: "hyp-grep",
    statement: "grepping src/ for the needle will locate the defect",
    priorConfidence: 0.5,
    posteriorConfidence: 0.5,
    supportRefs: [],
    contradictRefs: [],
    status: "open",
    ...overrides
  };
}

describe("RuntimeCuriosity — DEEP: hypotheses actually drive the Bayesian engine", () => {
  it("a seeded OPEN hypothesis is posterior-updated AND lifts the proposed experiment kind off 'observe'", () => {
    const h = openHypothesis();
    const rc = new RuntimeCuriosity(baseOptions({ hypotheses: [h] }));

    // Drive the SAME region every turn so the bandit selects a learnable frontier and
    // proposes. Every turn names the hypothesis; the STALLED turns refute it and the
    // PROGRESSING turns support it — exercising BOTH branches of the Bayesian revision
    // while keeping the hypothesis OPEN (so the proposal kind stays info-seeking 'query'
    // rather than collapsing back to 'observe' on a flip to 'refuted').
    const seq: CuriosityObserveInput[] = [
      { turn: 1, toolSignature: SIG, progressed: false, repeated: true, toolCount: 5, hypothesisId: h.id },
      { turn: 2, toolSignature: SIG, progressed: true, repeated: false, toolCount: 5, hypothesisId: h.id },
      { turn: 3, toolSignature: SIG, progressed: true, repeated: false, toolCount: 5, hypothesisId: h.id },
      { turn: 4, toolSignature: SIG, progressed: false, repeated: true, toolCount: 5, hypothesisId: h.id },
      { turn: 5, toolSignature: SIG, progressed: true, repeated: false, toolCount: 5, hypothesisId: h.id },
      { turn: 6, toolSignature: SIG, progressed: true, repeated: false, toolCount: 5, hypothesisId: h.id }
    ];
    const kinds = new Set<string>();
    let hypothesisIdOnProposal: string | undefined;
    for (const turn of seq) {
      const r = rc.observeTurn(turn);
      if (r.proposedExperiment !== null) {
        kinds.add(r.proposedExperiment.kind);
        hypothesisIdOnProposal = r.proposedExperiment.hypothesisId;
      }
    }

    // KEY 1: the hypothesis posterior was Bayesian-revised AWAY from its 0.5 prior, and
    // BOTH branches of the revision fired — support and refute refs were both appended.
    const updated = rc.hypothesis(h.id);
    expect(updated).toBeDefined();
    expect(updated!.posteriorConfidence).not.toBe(0.5);
    expect(updated!.supportRefs.length).toBeGreaterThan(0);
    expect(updated!.contradictRefs.length).toBeGreaterThan(0);

    // KEY 2: with an OPEN hypothesis attached, the engine lifts the proposed experiment
    // kind OFF the default 'observe' to the info-seeking 'query' — the previously-dead
    // branch — and never falls back to 'observe' while the hypothesis stays open. The
    // proposal also carries the id of the hypothesis it is investigating.
    expect(kinds.has("query")).toBe(true);
    expect(kinds.has("observe")).toBe(false);
    expect(hypothesisIdOnProposal).toBe(h.id);
  });

  it("default-OFF byte-identical: omitting hypotheses leaves every proposal kind 'observe' and updates no belief", () => {
    // Same stuck sequence, but NO seeded hypotheses and NO hypothesisId on input.
    const rc = new RuntimeCuriosity(baseOptions());
    let kindSeen: string | undefined;
    let anyHypothesisOnProposal = false;
    for (let t = 1; t <= 6; t += 1) {
      const r = rc.observeTurn(stuckTurn(t));
      if (r.proposedExperiment !== null) {
        kindSeen = r.proposedExperiment.kind;
        if (r.proposedExperiment.hypothesisId !== undefined) anyHypothesisOnProposal = true;
      }
    }

    // KEY: with no hypotheses the engine's belief store stays empty, so the proposal
    // kind is the pre-deepening default 'observe' and carries no hypothesisId.
    expect(kindSeen).toBe("observe");
    expect(anyHypothesisOnProposal).toBe(false);
    // And there is simply no hypothesis to read back.
    expect(rc.hypothesis("hyp-grep")).toBeUndefined();
  });

  it("explicit evidenceSupports overrides the progress-derived default", () => {
    const h = openHypothesis({ id: "hyp-override" });
    const rc = new RuntimeCuriosity(baseOptions({ hypotheses: [h] }));

    // progressed:false would DERIVE refute, but we explicitly force support each turn →
    // posterior must RISE above the 0.5 prior, proving the override threads through.
    for (let t = 1; t <= 6; t += 1) {
      rc.observeTurn({
        turn: t, toolSignature: SIG, progressed: false, repeated: true, toolCount: 5,
        hypothesisId: h.id, evidenceSupports: true
      });
    }

    const updated = rc.hypothesis(h.id);
    expect(updated).toBeDefined();
    expect(updated!.posteriorConfidence).toBeGreaterThan(0.5);
    expect(updated!.supportRefs.length).toBeGreaterThan(0);
    expect(updated!.contradictRefs.length).toBe(0);
  });
});
