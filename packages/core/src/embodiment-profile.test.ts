/**
 * embodiment-profile.test.ts
 *
 * Protocol: `omega-embodiment-profile/v0`.
 *
 * FALSIFIABLE, ANTI-HOLLOW tests for the unified embodiment profile assembler.
 *
 * Six required falsifiable tests:
 *
 *   (1) DEFAULT-OFF: createEmbodimentProfile({enabled:false}) === undefined; the
 *       no-op turn path adds nothing (golden shape of the profile-absent result).
 *
 *   (2) beforeTurn: recalls from the REAL memory loop AND returns a dual-process
 *       routing decision derived from the REAL router — assert both, not hand-rolled.
 *
 *   (3) afterTurn fan-out: fans out to memory.remember + tools.recordToolOutcome +
 *       learning.captureOutcome — assert each organ received the call (spy/state).
 *
 *   (4) consolidateIfDue: delegates to the memory loop's consolidation (reversible via
 *       the returned snapshotId).
 *
 *   (5) debias hook: a biased proposal is flagged (CONFIRMATION, shouldHoldBack true);
 *       a clean proposal passes (shouldHoldBack false).
 *
 *   (6) Determinism: same turn sequence → identical profile state (toEqual on routing
 *       decisions and memory recall strings).
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

import {
  createEmbodimentProfile,
  isEmbodimentAgentProfile,
  OMEGA_EMBODIMENT_PROFILE_PROTOCOL,
  type EmbodimentProfileOptions,
  type TurnContext,
  type TurnOutcome
} from "./embodiment-profile.js";

import type { EmbodiedProgressSignal } from "./embodied-curiosity-loop.js";

import {
  embeddingSimilarityPort,
  lexicalSimilarityPort
} from "./brain-memory.js";

import type { MemoryEmbedder } from "@omega/memory/machinery";
import { InMemoryEmbodiedLearningSink } from "./embodied-learning-loop.js";
import type { BenchmarkTaskOutcome } from "./benchmark-learning-bridge.js";
import type { BiasGuardRecord } from "./bias-guard.js";
import type { CollectiveEvidenceGate } from "./collective-knowledge.js";

// ---------------------------------------------------------------------------
// Deterministic test harness
// ---------------------------------------------------------------------------

/**
 * Same concept embedder used in embodied-memory-loop.test.ts so recall behaves
 * deterministically in the test environment.
 */
const CONCEPT_DIMENSIONS: ReadonlyArray<readonly string[]> = [
  ["rollback", "revert", "roll", "back", "undo", "reverting", "reverted", "rolling"],
  ["deploy", "deployment", "release", "ship", "production", "prod", "shipping"],
  ["fail", "failure", "failed", "broke", "broken", "regression", "outage", "incident"],
  ["database", "db", "migration", "schema", "sql", "table"],
  ["test", "testing", "spec", "assertion", "assert", "check"]
];

function conceptEmbed(text: string): number[] {
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/g).filter(Boolean);
  const vector = new Array<number>(CONCEPT_DIMENSIONS.length).fill(0);
  for (const token of tokens) {
    for (let dim = 0; dim < CONCEPT_DIMENSIONS.length; dim += 1) {
      if (CONCEPT_DIMENSIONS[dim]!.includes(token)) {
        vector[dim] = (vector[dim] ?? 0) + 1;
      }
    }
  }
  return vector;
}

const testEmbedder: MemoryEmbedder = { embed: (text) => Promise.resolve(conceptEmbed(text)) };

/** Fixed clock at t=0 for determinism. Advances via a counter when needed. */
function fixedClock(startMs = 1_000_000): () => number {
  let t = startMs;
  return () => t++;
}

/**
 * Build a deterministic profile options object with the memory lifecycle wired to the
 * concept embedder and lexical/embedding similarity ports.
 */
function deterministicOptions(extra: Partial<EmbodimentProfileOptions> = {}): EmbodimentProfileOptions {
  const clock = fixedClock();
  return {
    enabled: true,
    memory: {
      now: clock,
      lifecycle: {
        now: clock,
        backend: {
          similarity: lexicalSimilarityPort,
          embedder: testEmbedder,
          similarityFn: embeddingSimilarityPort
        }
      },
      consolidationPressureThreshold: 5,
      consolidationIntervalMs: 999_999_999 // prevent interval-only triggers in tests
    },
    ...extra
  };
}

/** A generalizable, redacted benchmark outcome for learning tests. */
const GENERALIZABLE_OUTCOME: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "swe-bench-example",
  resolved: false,
  failureMode: "unset",
  model: "test-model",
  lesson:
    "When patching a method, always mirror the sibling method's signature (use *args/**kwargs pass-through).",
  evidenceRefs: ["run_001"],
  tags: ["patching"]
};

// ---------------------------------------------------------------------------
// (1) DEFAULT-OFF
// ---------------------------------------------------------------------------

describe("(1) DEFAULT-OFF", () => {
  it("returns undefined when enabled is absent (zero side-effects)", () => {
    const result = createEmbodimentProfile({});
    expect(result).toBeUndefined();
  });

  it("returns undefined when enabled is false", () => {
    const result = createEmbodimentProfile({ enabled: false });
    expect(result).toBeUndefined();
  });

  it("returns undefined for any falsy enabled value (no coercion)", () => {
    // exactOptionalPropertyTypes: must pass a proper undefined, not a truthy coercion
    const result = createEmbodimentProfile({ enabled: undefined });
    expect(result).toBeUndefined();
  });

  it("golden: the no-op result shape is exactly undefined (byte-identical)", () => {
    // The profile-absent behavior is explicitly undefined — not an empty object,
    // not null, not a placeholder. This is the canonical golden default-OFF proof.
    const off1 = createEmbodimentProfile({});
    const off2 = createEmbodimentProfile({ enabled: false });
    expect(off1).toBeUndefined();
    expect(off2).toBeUndefined();
    // Both should be strictly equal to undefined (byte-identical no-op).
    expect(off1).toStrictEqual(off2);
  });

  it("type guard isEmbodimentAgentProfile returns false for undefined", () => {
    expect(isEmbodimentAgentProfile(undefined)).toBe(false);
    expect(isEmbodimentAgentProfile(null)).toBe(false);
    expect(isEmbodimentAgentProfile({})).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (2) beforeTurn: real memory recall + real dual-process routing
// ---------------------------------------------------------------------------

describe("(2) beforeTurn: real memory recall + real dual-process routing", () => {
  it("returns the protocol tag, empty recall string, and a routing decision on a fresh profile", async () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "what deployment steps failed?",
      signal: { novelty: 0.1, confidence: 0.9, risk: "low" }
    };

    const result = await profile.beforeTurn(ctx);

    // Protocol tag must be present.
    expect(result.protocol).toBe(OMEGA_EMBODIMENT_PROFILE_PROTOCOL);
    // No memories yet → empty addendum.
    expect(result.recallAddendum).toBe("");
    // Routing decision MUST come from the real router — assert its protocol tag.
    expect(result.routingDecision.protocol).toMatch(/omega-dual-process/);
    // Routine signal → fast path.
    expect(result.routingDecision.path).toBe("fast");
    expect(result.routingDecision.reason).toBe("routine_low_risk");
  });

  it("routes SLOW for a high-novelty signal — from the REAL router, not hand-rolled", async () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "unfamiliar edge case",
      signal: { novelty: 0.95, confidence: 0.9, risk: "low" }
    };

    const { routingDecision } = await profile.beforeTurn(ctx);

    // High novelty (0.95 >= 0.6 threshold) must route SLOW from the real organ.
    expect(routingDecision.path).toBe("slow");
    expect(routingDecision.reason).toBe("high_novelty");
  });

  it("surfaces a prior episode in the recall addendum after remember()", async () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    // Write a deployment-related episode first.
    await profile.memory.remember({
      content: "deployment to production failed: rollback triggered",
      tags: ["deploy", "fail"],
      importance: 0.9
    });

    // Recall on a deployment query should surface the episode.
    const ctx: TurnContext = {
      query: "what deployment steps failed?",
      signal: { novelty: 0.2, confidence: 0.8, risk: "low" }
    };

    const { recallAddendum } = await profile.beforeTurn(ctx);

    // The addendum must reference the episode (from the REAL memory organ, not hand-rolled).
    expect(recallAddendum).toContain("deployment");
    expect(recallAddendum).toContain("MEMORY CONTEXT");
    expect(recallAddendum).toContain("END MEMORY CONTEXT");
  });

  it("dual-process routing decision originates from the composed dualProcess organ", async () => {
    const profile = createEmbodimentProfile(
      deterministicOptions({
        dualProcessPolicy: { noveltyThreshold: 0.3 } // tighter threshold
      })
    );
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "test",
      signal: { novelty: 0.5, confidence: 0.9, risk: "low" }
    };

    const { routingDecision } = await profile.beforeTurn(ctx);

    // With threshold=0.3, novelty=0.5 ≥ 0.3 → SLOW from the REAL organ.
    expect(routingDecision.path).toBe("slow");
    expect(routingDecision.reason).toBe("high_novelty");
    // Policy reflects the injected override.
    expect(routingDecision.policy.noveltyThreshold).toBe(0.3);
  });
});

// ---------------------------------------------------------------------------
// (3) afterTurn fan-out: memory + tool + learning — assert each organ state
// ---------------------------------------------------------------------------

describe("(3) afterTurn fan-out to all three organs", () => {
  it("calls memory.remember when episode is provided (spy on organ state)", async () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    // Spy: use the real organ — check state AFTER the call.
    const ctx: TurnContext = {
      query: "git push",
      signal: { novelty: 0.1, confidence: 0.9, risk: "low" }
    };

    const outcome: TurnOutcome = {
      episode: {
        content: "ran git push; pushed to main successfully",
        tags: ["git"],
        importance: 0.7
      }
    };

    const result = await profile.afterTurn(ctx, outcome);

    // afterTurn must return a rememberId derived from the memory organ.
    expect(result.rememberId).toBeDefined();
    expect(typeof result.rememberId).toBe("string");
    expect(result.protocol).toBe(OMEGA_EMBODIMENT_PROFILE_PROTOCOL);

    // Verify the memory organ received the call: recall should now surface it.
    const recallResult = await profile.beforeTurn({
      query: "git push",
      signal: { novelty: 0.1, confidence: 0.9, risk: "low" }
    });
    expect(recallResult.recallAddendum).toContain("git push");
  });

  it("calls tools.recordToolOutcome when toolOutcome is provided", async () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    // Adopt a tool first so the library knows about it.
    profile.tools.adoptTool({
      id: "deploy_tool",
      description: "runs a deployment pipeline",
      capabilityTags: ["deploy"],
      inputSchema: {},
      outputSchema: {}
    });

    const ctx: TurnContext = {
      query: "run deploy",
      signal: { novelty: 0.1, confidence: 0.9, risk: "low" }
    };

    const outcome: TurnOutcome = {
      toolOutcome: { toolId: "deploy_tool", outcome: "success", latencyMs: 100 }
    };

    const result = await profile.afterTurn(ctx, outcome);

    expect(result.toolRecorded).toBe(true);

    // Verify the tool organ received the call: the library should now show stats.
    const entry = profile.tools.library.entries.get("deploy_tool");
    expect(entry).toBeDefined();
    expect(entry?.invocationCount).toBe(1);
    expect(entry?.successCount).toBe(1);
  });

  it("calls learning.captureOutcome when benchmarkOutcome is provided", async () => {
    const sink = new InMemoryEmbodiedLearningSink();

    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "benchmark task",
      signal: { novelty: 0.2, confidence: 0.8, risk: "low" }
    };

    const outcome: TurnOutcome = {
      benchmarkOutcome: GENERALIZABLE_OUTCOME,
      learningSink: sink
    };

    const result = await profile.afterTurn(ctx, outcome);

    // afterTurn must return a captureOutcome from the REAL learning organ.
    expect(result.captureOutcome).toBeDefined();
    expect(result.captureOutcome?.captured).toBe(true);

    // Verify the learning organ wrote to the sink.
    expect(sink.captured).toHaveLength(1);
    const experience = sink.captured[0]!;
    expect(experience.lesson).toContain("mirror the sibling method");
  });

  it("fans out to ALL three organs simultaneously when all fields provided", async () => {
    const sink = new InMemoryEmbodiedLearningSink();

    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    profile.tools.adoptTool({
      id: "search_tool",
      description: "searches files",
      capabilityTags: ["search"],
      inputSchema: {},
      outputSchema: {}
    });

    const ctx: TurnContext = {
      query: "search for errors in the codebase",
      signal: { novelty: 0.3, confidence: 0.7, risk: "medium" }
    };

    const outcome: TurnOutcome = {
      episode: {
        content: "searched for errors: found 3 lint issues",
        tags: ["search"],
        importance: 0.5
      },
      toolOutcome: { toolId: "search_tool", outcome: "success", latencyMs: 50 },
      benchmarkOutcome: GENERALIZABLE_OUTCOME,
      learningSink: sink
    };

    const result = await profile.afterTurn(ctx, outcome);

    // All three organs received their calls.
    expect(result.rememberId).toBeDefined();
    expect(result.toolRecorded).toBe(true);
    expect(result.captureOutcome?.captured).toBe(true);

    // Verify organ state directly.
    const toolEntry = profile.tools.library.entries.get("search_tool");
    expect(toolEntry?.invocationCount).toBe(1);
    expect(sink.captured).toHaveLength(1);
  });

  it("skips organs whose outcome fields are absent (partial fan-out)", async () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "no-op turn",
      signal: { novelty: 0.1, confidence: 0.9, risk: "low" }
    };

    // Only episode provided — no tool, no learning.
    const result = await profile.afterTurn(ctx, {
      episode: { content: "some action taken", tags: [] }
    });

    expect(result.rememberId).toBeDefined();
    expect(result.toolRecorded).toBeUndefined();
    expect(result.captureOutcome).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (4) consolidateIfDue: delegates to memory loop (reversible)
// ---------------------------------------------------------------------------

describe("(4) consolidateIfDue delegates to memory loop", () => {
  it("returns 'skipped' when episodic count is below threshold", async () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    // No memories written → skip.
    const receipt = await profile.consolidateIfDue();
    expect(receipt.reason).toBe("skipped");
    expect(receipt.promotedSemanticCount).toBe(0);
    expect(receipt.demotedEpisodicCount).toBe(0);
  });

  it("triggers consolidation at the pressure threshold and returns a snapshotId (reversible)", async () => {
    // Use threshold=3 for a quick test.
    const profile = createEmbodimentProfile(
      deterministicOptions({
        memory: {
          ...deterministicOptions().memory,
          consolidationPressureThreshold: 3,
          consolidationIntervalMs: 999_999_999
        }
      })
    );
    expect(profile).toBeDefined();
    if (!profile) return;

    // Write 3 distinct episodes to hit the threshold.
    for (let i = 0; i < 3; i++) {
      await profile.memory.remember({
        content: `episode content ${i}: step taken successfully`,
        tags: [`step-${i}`],
        importance: 0.6
      });
    }

    const receipt = await profile.consolidateIfDue();

    // Consolidation should have triggered (pressure threshold = 3 hit).
    expect(receipt.reason).toBe("pressure");
    // snapshotId must be defined (reversibility token from the memory organ).
    expect(receipt.snapshotId).toBeDefined();

    // Reversibility: rollback via the memory organ itself.
    const rolledBack = await profile.memory.rollback(receipt.snapshotId!);
    expect(rolledBack).toBe(true);
  });

  it("consolidateIfDue result protocol matches the memory loop protocol", async () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    const receipt = await profile.consolidateIfDue();
    // The receipt comes from the real memory loop organ.
    expect(receipt.protocol).toMatch(/omega-embodied-memory-loop/);
  });
});

// ---------------------------------------------------------------------------
// (5) debias hook: biased proposal flagged; clean proposal passes
// ---------------------------------------------------------------------------

describe("(5) debias hook (bias guard)", () => {
  it("flags a confirmation-biased proposal (high confirming, zero disconfirming)", () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    const biasedRecord: BiasGuardRecord = {
      conclusion: "Approach X is clearly the best choice.",
      confirmingEvidenceCount: 12,
      disconfirmingEvidenceCount: 0
    };

    const result = profile.debias(biasedRecord);

    expect(result.protocol).toMatch(/omega-bias-guard/);
    // CONFIRMATION must be flagged.
    const confirmationFlag = result.flags.find((f) => f.kind === "CONFIRMATION");
    expect(confirmationFlag).toBeDefined();
    // Should hold back (score > default threshold of 0.5).
    expect(result.shouldHoldBack).toBe(true);
  });

  it("passes a clean proposal (balanced evidence, no biases flagged)", () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    // Balanced: equal confirming and disconfirming evidence.
    const cleanRecord: BiasGuardRecord = {
      conclusion: "The migration approach is viable with the tradeoffs noted.",
      confirmingEvidenceCount: 3,
      disconfirmingEvidenceCount: 2
    };

    const result = profile.debias(cleanRecord);

    expect(result.flags).toHaveLength(0);
    expect(result.biasScore).toBe(0);
    expect(result.shouldHoldBack).toBe(false);
  });

  it("debias result derives from the REAL bias guard organ (isBiasGuardResult guard)", () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    const record: BiasGuardRecord = {
      conclusion: "Test",
      confirmingEvidenceCount: 1,
      disconfirmingEvidenceCount: 1
    };

    const result = profile.debias(record);

    // The result must be a valid BiasGuardResult from the real organ.
    expect(result.protocol).toMatch(/omega-bias-guard/);
    expect(Array.isArray(result.flags)).toBe(true);
    expect(typeof result.biasScore).toBe("number");
    expect(typeof result.shouldHoldBack).toBe("boolean");
  });
});

// ---------------------------------------------------------------------------
// (6) Determinism: same turn sequence → identical profile state
// ---------------------------------------------------------------------------

describe("(6) Determinism: same turn sequence → identical state", () => {
  it("two profiles built from the same options produce the same routing decision for the same signal", async () => {
    const opts = deterministicOptions();
    const profile1 = createEmbodimentProfile(opts);
    const profile2 = createEmbodimentProfile(opts);
    expect(profile1).toBeDefined();
    expect(profile2).toBeDefined();
    if (!profile1 || !profile2) return;

    const ctx: TurnContext = {
      query: "deployment failure check",
      signal: { novelty: 0.7, confidence: 0.4, risk: "high" }
    };

    const r1 = await profile1.beforeTurn(ctx);
    const r2 = await profile2.beforeTurn(ctx);

    // Routing decisions must be byte-identical (pure function, same policy).
    expect(r1.routingDecision).toEqual(r2.routingDecision);
    // Recall strings must be identical (same memory state: empty → "").
    expect(r1.recallAddendum).toEqual(r2.recallAddendum);
  });

  it("recall string is deterministic for the same episode + query pair (toEqual)", async () => {
    const opts1 = deterministicOptions();
    const opts2 = deterministicOptions();
    const profile1 = createEmbodimentProfile(opts1);
    const profile2 = createEmbodimentProfile(opts2);
    expect(profile1).toBeDefined();
    expect(profile2).toBeDefined();
    if (!profile1 || !profile2) return;

    const episode = {
      content: "ran database migration: schema updated successfully",
      tags: ["database", "migration"],
      importance: 0.8
    };

    // Write the same episode to both.
    await profile1.memory.remember(episode);
    await profile2.memory.remember(episode);

    const ctx: TurnContext = {
      query: "database migration status",
      signal: { novelty: 0.2, confidence: 0.8, risk: "low" }
    };

    const r1 = await profile1.beforeTurn(ctx);
    const r2 = await profile2.beforeTurn(ctx);

    // Same episode + same query → identical recall addendum.
    expect(r1.recallAddendum).toEqual(r2.recallAddendum);
    expect(r1.recallAddendum).toContain("migration");
  });

  it("debias is pure: same record → identical BiasGuardResult (toEqual)", () => {
    const profile1 = createEmbodimentProfile(deterministicOptions());
    const profile2 = createEmbodimentProfile(deterministicOptions());
    expect(profile1).toBeDefined();
    expect(profile2).toBeDefined();
    if (!profile1 || !profile2) return;

    const record: BiasGuardRecord = {
      conclusion: "Decision Y is optimal.",
      confirmingEvidenceCount: 8,
      disconfirmingEvidenceCount: 0,
      participantCount: 5,
      dissentCount: 0
    };

    const r1 = profile1.debias(record);
    const r2 = profile2.debias(record);

    // Same record → same result (deterministic pure function).
    expect(r1).toEqual(r2);
  });
});

// ---------------------------------------------------------------------------
// (7) CURIOSITY-ON-STALL: embodied-curiosity loop wired into the profile
// ---------------------------------------------------------------------------

describe("(7) CURIOSITY-ON-STALL: stall detection → exploration proposal", () => {
  /**
   * A progress signal with zero new information (primary stall criterion) and low confidence /
   * high prediction error so the curiosity organ can also detect a gap and rank a subgoal.
   *
   * The two axes are independent:
   *   - Stall detector fires on: newInformationGained = 0.0 (< noProgressThreshold 0.1)
   *   - Curiosity organ produces a ranked goal (score > 0.1 minimum) because:
   *       learningProgress = priorError - predictionError = 0.9 - 0.4 = 0.5
   *       frontierWeight(competence=0.2, band=[0.2,0.8]) ≈ 0.4
   *       noveltyFactor = 0.5 + 0.5 * 0.8 = 0.9
   *       score ≈ 0.5 * 0.4 * 0.9 = 0.18  ← above minInformationGain threshold of 0.1
   */
  const NO_PROGRESS_SIGNAL: EmbodiedProgressSignal = {
    topic: "file-patching",
    newInformationGained: 0.0, // below noProgressThreshold of 0.1 → stall trigger
    confidence: 0.2,           // below lowConfidenceThreshold of 0.5 → low_confidence gap
    predictionError: 0.4,      // current error
    priorError: 0.9,           // prior error was higher → learningProgress = 0.5 → reducible
    novelty: 0.8               // above noveltyThreshold 0.6 → novel_input gap + boosts scoring
  };

  /** A progress signal with meaningful new information (non-stall). */
  const PROGRESS_SIGNAL: EmbodiedProgressSignal = {
    topic: "file-patching",
    newInformationGained: 0.8 // above threshold
  };

  it("(stall positive) exploration proposal present after feeding the stall window of no-progress signals", async () => {
    // Configure curiosity with a 3-turn stall window (the default).
    const profile = createEmbodimentProfile({
      ...deterministicOptions(),
      curiosity: { stallWindowTurns: 3, noProgressThreshold: 0.1 }
    });
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "patch the failing file",
      signal: { novelty: 0.5, confidence: 0.5, risk: "low" }
    };

    // Feed 3 consecutive no-progress signals via afterTurn.
    for (let i = 0; i < 3; i++) {
      await profile.afterTurn(ctx, { progress: NO_PROGRESS_SIGNAL });
    }

    // beforeTurn should now detect a stall and return an exploration proposal.
    const result = await profile.beforeTurn(ctx);

    expect(result.exploration).toBeDefined();
    // The proposal must carry the curiosity loop's protocol tag.
    expect(result.exploration!.protocol).toBe("omega-embodied-curiosity-loop/v0");
    // hasReducibleFrontier must be true (there is at least one subgoal to explore).
    expect(result.exploration!.hasReducibleFrontier).toBe(true);
    // The top goal must reference the stalled topic.
    expect(result.exploration!.rankedGoals.length).toBeGreaterThan(0);
    expect(result.exploration!.rankedGoals[0]!.topic).toBe("file-patching");
  });

  it("(stall negative) exploration field absent while progress is being made", async () => {
    const profile = createEmbodimentProfile({
      ...deterministicOptions(),
      curiosity: { stallWindowTurns: 3, noProgressThreshold: 0.1 }
    });
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "patch the failing file",
      signal: { novelty: 0.5, confidence: 0.5, risk: "low" }
    };

    // Feed 3 turns with genuine progress (newInformationGained = 0.8).
    for (let i = 0; i < 3; i++) {
      await profile.afterTurn(ctx, { progress: PROGRESS_SIGNAL });
    }

    // Buffer has 3 progress signals; detectStall should return false.
    const result = await profile.beforeTurn(ctx);

    // exploration MUST be absent (not stalled, conditional spread NOT triggered).
    expect(result.exploration).toBeUndefined();
    expect("exploration" in result).toBe(false);
  });

  it("(stall partial) exploration absent when only 2 of 3 required no-progress signals fed", async () => {
    // Window is 3; only 2 no-progress signals → not yet stalled.
    const profile = createEmbodimentProfile({
      ...deterministicOptions(),
      curiosity: { stallWindowTurns: 3 }
    });
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "test partial window",
      signal: { novelty: 0.2, confidence: 0.8, risk: "low" }
    };

    await profile.afterTurn(ctx, { progress: NO_PROGRESS_SIGNAL });
    await profile.afterTurn(ctx, { progress: NO_PROGRESS_SIGNAL });
    // Only 2 signals in the buffer; stall window=3 → detectStall returns false.

    const result = await profile.beforeTurn(ctx);
    expect(result.exploration).toBeUndefined();
  });

  it("(DEFAULT-OFF) exploration never appears when curiosity option is absent", async () => {
    // No curiosity option → curiosity is fully DEFAULT-OFF.
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "this turn always stalls",
      signal: { novelty: 0.5, confidence: 0.3, risk: "low" }
    };

    // Feed 10 no-progress signals — far beyond any stall window.
    for (let i = 0; i < 10; i++) {
      await profile.afterTurn(ctx, { progress: NO_PROGRESS_SIGNAL });
    }

    // Without curiosity configured the buffer is never read, exploration never set.
    const result = await profile.beforeTurn(ctx);
    expect(result.exploration).toBeUndefined();
    expect("exploration" in result).toBe(false);
  });

  it("(determinism) same no-progress buffer → identical exploration proposal (rankedGoals toEqual)", async () => {
    const makeProfile = () =>
      createEmbodimentProfile({
        ...deterministicOptions(),
        curiosity: { stallWindowTurns: 3 }
      })!;

    const p1 = makeProfile();
    const p2 = makeProfile();

    const ctx: TurnContext = {
      query: "reproduce stall deterministically",
      signal: { novelty: 0.4, confidence: 0.6, risk: "low" }
    };

    const stallSignal: EmbodiedProgressSignal = {
      topic: "schema-migration",
      newInformationGained: 0.0,
      confidence: 0.2,
      predictionError: 0.4,
      priorError: 0.9,
      novelty: 0.8
    };

    for (let i = 0; i < 3; i++) {
      await p1.afterTurn(ctx, { progress: stallSignal });
      await p2.afterTurn(ctx, { progress: stallSignal });
    }

    const r1 = await p1.beforeTurn(ctx);
    const r2 = await p2.beforeTurn(ctx);

    expect(r1.exploration).toBeDefined();
    expect(r2.exploration).toBeDefined();
    // The RANKING must be deterministic given fixed inputs. `createdAt` is an inherently wall-clock
    // field (it can differ by 1ms when two calls straddle a millisecond boundary) and is NOT part of
    // the determinism contract — strip it before comparing so the test isn't a clock-race flake.
    const withoutTimestamps = (items: readonly unknown[]): unknown[] =>
      items.map((item) => {
        const copy = { ...(item as Record<string, unknown>) };
        delete copy.createdAt;
        return copy;
      });
    expect(withoutTimestamps(r1.exploration!.rankedGoals)).toEqual(withoutTimestamps(r2.exploration!.rankedGoals));
    expect(withoutTimestamps(r1.exploration!.detectedGaps)).toEqual(withoutTimestamps(r2.exploration!.detectedGaps));
    expect(r1.exploration!.hasReducibleFrontier).toBe(r2.exploration!.hasReducibleFrontier);
  });

  it("(stall recovery) exploration disappears after a progress signal resets the tail", async () => {
    // Stall triggers after 3 no-progress; then a single progress signal should un-stall.
    const profile = createEmbodimentProfile({
      ...deterministicOptions(),
      curiosity: { stallWindowTurns: 3 }
    });
    expect(profile).toBeDefined();
    if (!profile) return;

    const ctx: TurnContext = {
      query: "stall then recover",
      signal: { novelty: 0.3, confidence: 0.7, risk: "low" }
    };

    // Trigger stall.
    for (let i = 0; i < 3; i++) {
      await profile.afterTurn(ctx, { progress: NO_PROGRESS_SIGNAL });
    }
    const stalledResult = await profile.beforeTurn(ctx);
    expect(stalledResult.exploration).toBeDefined();

    // Now feed a progress signal → the tail of the buffer breaks the stall window.
    // Buffer is now: [no-progress, no-progress, no-progress, progress] → last 3 = [no, no, progress] → not all stalled.
    await profile.afterTurn(ctx, { progress: PROGRESS_SIGNAL });
    const recoveredResult = await profile.beforeTurn(ctx);
    expect(recoveredResult.exploration).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (8) MULTI-SCOPE MEMORY: private isolation + governed shared promotion
// ---------------------------------------------------------------------------

describe("(8) MULTI-SCOPE MEMORY: layered private/shared backend", () => {
  it("hides scope A's private memory from scope B until governed promotion", async () => {
    const allowPromotion = vi.fn<CollectiveEvidenceGate>(() => ({
      endorse: true,
      reason: "approved for shared recall"
    }));

    const profile = createEmbodimentProfile(
      deterministicOptions({
        layeredMemory: {
          enabled: true,
          promotionGate: allowPromotion
        }
      })
    );
    expect(profile).toBeDefined();
    if (!profile) return;

    const scopeA = { agentId: "scope-a", tenantId: "tenant-1" };
    const scopeB = { agentId: "scope-b", tenantId: "tenant-1" };

    const ctxA: TurnContext = {
      query: "deployment rollback pool drain",
      signal: { novelty: 0.2, confidence: 0.8, risk: "low" },
      memoryScope: scopeA
    };
    const ctxB: TurnContext = {
      query: "deployment rollback pool drain",
      signal: { novelty: 0.2, confidence: 0.8, risk: "low" },
      memoryScope: scopeB
    };

    const write = await profile.afterTurn(ctxA, {
      episode: {
        content: "scope A learned: drain the pool before deployment rollback",
        tags: ["deploy", "rollback"],
        importance: 0.95
      }
    });
    expect(write.rememberId).toBeDefined();

    const ownPrivateRecall = await profile.beforeTurn(ctxA);
    const otherPrivateRecall = await profile.beforeTurn(ctxB);

    expect(ownPrivateRecall.recallAddendum).toContain(
      "drain the pool before deployment rollback"
    );
    expect(ownPrivateRecall.recallAddendum).toContain("private");
    expect(otherPrivateRecall.recallAddendum).toBe("");
    expect(otherPrivateRecall.recallAddendum).not.toEqual(
      ownPrivateRecall.recallAddendum
    );

    expect(profile.promoteMemory).toBeDefined();
    const promoted = await profile.promoteMemory!(write.rememberId!, scopeA);
    expect(promoted.promoted).toBe(true);
    expect(allowPromotion).toHaveBeenCalledTimes(1);

    const otherSharedRecall = await profile.beforeTurn(ctxB);
    expect(otherSharedRecall.recallAddendum).toContain(
      "drain the pool before deployment rollback"
    );
    expect(otherSharedRecall.recallAddendum).toContain("shared");
    expect(otherSharedRecall.recallAddendum).not.toEqual(
      otherPrivateRecall.recallAddendum
    );
  });
});

// ---------------------------------------------------------------------------
// Bonus: protocol + type-guard assertions
// ---------------------------------------------------------------------------

describe("protocol constant + type guard", () => {
  it("protocol constant matches the v0 spec", () => {
    expect(OMEGA_EMBODIMENT_PROFILE_PROTOCOL).toBe("omega-embodiment-profile/v0");
  });

  it("isEmbodimentAgentProfile accepts a live profile", () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(isEmbodimentAgentProfile(profile)).toBe(true);
  });

  it("profile.protocol field equals the constant", () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile?.protocol).toBe(OMEGA_EMBODIMENT_PROFILE_PROTOCOL);
  });

  it("all five organ references are non-null on an enabled profile", () => {
    const profile = createEmbodimentProfile(deterministicOptions());
    expect(profile).toBeDefined();
    if (!profile) return;
    expect(profile.memory).toBeDefined();
    expect(profile.tools).toBeDefined();
    expect(profile.learning).toBeDefined();
    expect(profile.dualProcess).toBeDefined();
    expect(profile.guard).toBeDefined();
  });
});
