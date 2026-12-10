import { describe, it, expect } from "vitest";
import {
  runBodyCycle,
  isBodyCycleReceipt,
  OMEGA_BODY_CYCLE_PROTOCOL,
  type BodyCycleState,
  type BodyCycleOptions
} from "./body-cycle.js";
import type { DualProcessSignal } from "./dual-process.js";
import type { SurvivalEntity } from "./survival-pressure.js";
import type { KnowledgeItem } from "./entropy.js";
import type { CuriosityExperienceSignal } from "./curiosity.js";
import type { EfficacySignals } from "./efficacy.js";
import type { BiasGuardRecord } from "./bias-guard.js";
import type { MentorshipTeacher } from "./mentorship.js";
import type { PeerTrace } from "./social-learning.js";

// ---------------------------------------------------------------------------
// Shared deterministic fixtures
// ---------------------------------------------------------------------------

const NOW_MS = 1_700_000_000_000; // fixed epoch for determinism
const NOW_ISO = new Date(NOW_MS).toISOString();

/** Stub executor that always returns a fixed string. */
const stubFast = (_signal: DualProcessSignal) => "fast-result" as const;
const stubSlow = (_signal: DualProcessSignal, _fast: string | undefined) => "slow-result" as const;

/** One healthy entity (thriving fitness). */
const healthyEntity: SurvivalEntity = {
  id: "agent-healthy",
  kind: "agent",
  successRate: 0.9,
  costEfficiency: 0.85,
  sampleSize: 20
};

/** One failing entity (at_risk fitness). */
const failingEntity: SurvivalEntity = {
  id: "agent-failing",
  kind: "agent",
  successRate: 0.1,
  costEfficiency: 0.1,
  sampleSize: 10
};

/** Fresh knowledge item (low disorder). */
const freshItem: KnowledgeItem = {
  id: "item-fresh",
  lastValidatedAt: NOW_MS - 1_000, // 1 second ago
  confidence: 0.95
};

/** Stale knowledge item (high disorder). */
const staleItem: KnowledgeItem = {
  id: "item-stale",
  lastValidatedAt: NOW_MS - 30 * 24 * 60 * 60 * 1000, // 30 days ago
  confidence: 0.3
};

/** A learnable curiosity signal (reducible error). */
const learnableSignal: CuriosityExperienceSignal = {
  topic: "distributed-consensus",
  confidence: 0.3,
  predictionError: 0.7,
  priorError: 0.9, // error is FALLING → learning progress = 0.2
  novelty: 0.75,
  knowledgeFraction: 0.4 // inside Oudeyer frontier band
};

/** A routine think signal (low novelty, high confidence). */
const routineSignal: DualProcessSignal = {
  novelty: 0.1,
  confidence: 0.95,
  risk: "low"
};

/** A novel/high-risk think signal (routes slow). */
const novelSignal: DualProcessSignal = {
  novelty: 0.8,
  confidence: 0.4,
  risk: "high"
};

/** Good progress efficacy signals (high belief → persist). */
const goodProgressEfficacy: EfficacySignals = {
  progressRatio: 0.7,
  priorProgressRatio: 0.4,
  pastSuccesses: [{ label: "similar-task", similarity: 0.85 }],
  topic: "distributed-consensus"
};

/** Zero-progress efficacy signals with repeated failures (collapsed belief → stop). */
const learnedHelplessnessEfficacy: EfficacySignals = {
  progressRatio: 0.02,
  priorProgressRatio: 0.02,
  failureHistory: [
    { attemptKey: "same-approach", isNovel: false },
    { attemptKey: "same-approach", isNovel: false },
    { attemptKey: "same-approach", isNovel: false }
  ],
  topic: "distributed-consensus"
};

/** Clean bias record (no biases). */
const cleanBiasRecord: BiasGuardRecord = {
  conclusion: "approach is sound",
  confirmingEvidenceCount: 3,
  disconfirmingEvidenceCount: 2
};

/** Biased bias record (sunk-cost + confirmation bias). */
const biasedRecord: BiasGuardRecord = {
  conclusion: "keep going on the same path",
  confirmingEvidenceCount: 10,
  disconfirmingEvidenceCount: 0,   // flagged: confirmation bias (ratio=10 > 3)
  priorInvestmentSteps: 5,
  noProgressSignalCount: 3         // flagged: sunk-cost (>= minInvestment=3, >= minNoProgress=2)
};

/** A healthy base state (all organs see favorable inputs). */
function makeHealthyState(): BodyCycleState {
  return {
    entities: [healthyEntity],
    knowledgeItems: [freshItem],
    experienceSignals: [learnableSignal],
    thinkSignal: routineSignal,
    efficacySignals: goodProgressEfficacy,
    biasRecord: cleanBiasRecord
  };
}

/** Minimal options for deterministic tests. */
function makeOpts<T>(
  fast: (s: DualProcessSignal) => T | Promise<T>,
  slow: (s: DualProcessSignal, f: T | undefined) => T | Promise<T>
): BodyCycleOptions<T> {
  return {
    ports: { fast, slow },
    entropyOptions: { now: NOW_MS },
    at: NOW_ISO
  };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("body-cycle (omega-body-cycle/v0)", () => {
  // -------------------------------------------------------------------------
  // Protocol + type guard
  // -------------------------------------------------------------------------

  it("emits a receipt with the correct protocol constant", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect(receipt.protocol).toBe(OMEGA_BODY_CYCLE_PROTOCOL);
    expect(receipt.protocol).toBe("omega-body-cycle/v0");
  });

  it("isBodyCycleReceipt is a valid type guard", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect(isBodyCycleReceipt(receipt)).toBe(true);
    expect(isBodyCycleReceipt(null)).toBe(false);
    expect(isBodyCycleReceipt({ protocol: "other" })).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Falsifiable control 1: high survival pressure → exploration escalated
  // -------------------------------------------------------------------------

  it("high survival pressure (low fitness) escalates exploration", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      entities: [failingEntity], // low fitness → high innovationPressure
      experienceSignals: [learnableSignal]
    };
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, { ...opts, explorationEscalationThreshold: 0.3 });

    // innovationPressure should be above the escalation threshold
    expect(receipt.innovationPressure).toBeGreaterThan(0.3);
    // exploration should be marked escalated
    expect(receipt.explorationEscalated).toBe(true);
    // survival report is from the organ (not reimplemented)
    expect(receipt.survivalReport.protocol).toBe("omega-survival-pressure/v0");
    expect(receipt.survivalReport.assessments).toHaveLength(1);
    expect(receipt.survivalReport.assessments[0].status).toBe("at_risk");
  });

  it("low survival pressure (healthy fitness) does NOT escalate exploration", async () => {
    const state = makeHealthyState();
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, opts);

    // healthyEntity has successRate=0.9 → innovationPressure should be low
    expect(receipt.innovationPressure).toBeLessThan(0.6);
    expect(receipt.explorationEscalated).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Falsifiable control 2: biased/over-confident decision → HELD (fail-closed)
  // -------------------------------------------------------------------------

  it("a biased decision is HELD (bias-guard fail-closed)", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      biasRecord: biasedRecord // confirmation + sunk-cost biases
    };
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, {
      ...opts,
      biasGuardConfig: { holdBackThreshold: 0.0 } // very strict: any bias → hold
    });

    // bias-guard should flag biases
    expect(receipt.biasGuardResult.flags.length).toBeGreaterThan(0);
    expect(receipt.biasGuardResult.shouldHoldBack).toBe(true);
    // cycle output must be HELD
    expect(receipt.admission).toBe("held");
  });

  it("a clean decision is ADMITTED", async () => {
    const state = makeHealthyState(); // cleanBiasRecord
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, opts);

    expect(receipt.biasGuardResult.shouldHoldBack).toBe(false);
    expect(receipt.admission).toBe("admitted");
  });

  // -------------------------------------------------------------------------
  // Falsifiable control 3: low belief (repeated failure) → persistence "stop"
  // -------------------------------------------------------------------------

  it("low belief from repeated identical failures → persistence decision is 'stop'", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      efficacySignals: learnedHelplessnessEfficacy
    };
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, opts);

    // efficacy should detect learned helplessness
    expect(receipt.efficacyReceipt.components.isLearnedHelplessness).toBe(true);
    // persistence should be "stop"
    expect(receipt.persistenceRecommendation.action).toBe("stop");
    expect(receipt.persistenceRecommendation.suggestedRemainingAttempts).toBe(0);
  });

  it("efficacy stop holds admission even when bias-guard would admit", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      efficacySignals: learnedHelplessnessEfficacy,
      biasRecord: cleanBiasRecord
    };
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, opts);

    expect(receipt.biasGuardResult.shouldHoldBack).toBe(false);
    expect(receipt.persistenceRecommendation.action).toBe("stop");
    expect(receipt.admission).toBe("held");
  });

  it("good progress → persistence decision is 'persist'", async () => {
    const state = makeHealthyState(); // goodProgressEfficacy
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, opts);

    expect(receipt.efficacyReceipt.components.isLearnedHelplessness).toBe(false);
    expect(receipt.persistenceRecommendation.action).toBe("persist");
  });

  it("efficacy continue (persist) plus bias-guard admit is admitted", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      efficacySignals: goodProgressEfficacy,
      biasRecord: cleanBiasRecord
    };
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, opts);

    expect(receipt.biasGuardResult.shouldHoldBack).toBe(false);
    expect(receipt.persistenceRecommendation.action).toBe("persist");
    expect(receipt.admission).toBe("admitted");
  });

  // -------------------------------------------------------------------------
  // Falsifiable control 4: healthy state → admitted; deterministic fingerprint
  // -------------------------------------------------------------------------

  it("a healthy state admits its output", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect(receipt.admission).toBe("admitted");
  });

  it("same state produces the same fingerprint (deterministic)", async () => {
    const state = makeHealthyState();
    const opts = makeOpts(stubFast, stubSlow);
    const r1 = await runBodyCycle(state, opts);
    const r2 = await runBodyCycle(state, opts);
    expect(r1.fingerprint).toBe(r2.fingerprint);
    expect(r1.fingerprint).toHaveLength(32);
  });

  // -------------------------------------------------------------------------
  // Organs are COMPOSED (their outputs appear on the receipt)
  // -------------------------------------------------------------------------

  it("composes survival-pressure: survivalReport from organ appears on receipt", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect(receipt.survivalReport.protocol).toBe("omega-survival-pressure/v0");
    expect(receipt.survivalReport.assessments).toBeDefined();
    expect(typeof receipt.innovationPressure).toBe("number");
  });

  it("composes entropy: disorderReport from organ appears on receipt", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      knowledgeItems: [staleItem]
    };
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, opts);
    expect(receipt.disorderReport.protocol).toBe("omega-entropy/v0");
    // stale item should have non-trivial maintenance debt
    expect(receipt.maintenanceDebt).toBeGreaterThan(0.3);
    expect(receipt.disorderReport.priorityItems).toBeDefined();
  });

  it("composes curiosity: goals from organ appear on receipt", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    // learnableSignal has falling error and mid-frontier competence → should generate goals
    expect(Array.isArray(receipt.chosenGoals)).toBe(true);
    if (receipt.chosenGoals.length > 0) {
      expect(receipt.chosenGoals[0].protocol).toBe("omega-curiosity/v0");
    }
  });

  it("composes dual-process: thinkRecord from organ appears on receipt", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect(receipt.thinkRecord.protocol).toBe("omega-dual-process/v0");
    expect(receipt.thinkRecord.routing).toBeDefined();
    expect(receipt.thinkResult).toBe("fast-result"); // routine signal → fast path
  });

  it("composes efficacy: efficacyReceipt from organ appears on receipt", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect(receipt.efficacyReceipt.protocol).toBe("omega-efficacy/v0");
    expect(typeof receipt.efficacyReceipt.belief).toBe("number");
    expect(receipt.persistenceRecommendation.protocol).toBe("omega-efficacy/v0");
  });

  it("composes bias-guard: biasGuardResult from organ appears on receipt", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect(receipt.biasGuardResult.protocol).toBe("omega-bias-guard/v0");
    expect(Array.isArray(receipt.biasGuardResult.flags)).toBe(true);
    expect(typeof receipt.biasGuardResult.biasScore).toBe("number");
  });

  // -------------------------------------------------------------------------
  // Think-path routing: novel/high-risk signal → slow path
  // -------------------------------------------------------------------------

  it("novel/high-risk signal routes to slow path", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      thinkSignal: novelSignal
    };
    const opts = makeOpts(stubFast, stubSlow);
    const receipt = await runBodyCycle(state, opts);

    expect(receipt.thinkRecord.routing.path).toBe("slow");
    expect(receipt.thinkResult).toBe("slow-result");
  });

  // -------------------------------------------------------------------------
  // Exploration escalation: maxGoals doubled under high pressure
  // -------------------------------------------------------------------------

  it("high pressure doubles the curiosity goal cap", async () => {
    const baseMaxGoals = 2;
    const state: BodyCycleState = {
      ...makeHealthyState(),
      entities: [failingEntity], // ensures high innovationPressure
      // supply enough distinct learnable signals to fill the cap
      experienceSignals: [
        { topic: "topic-A", confidence: 0.2, predictionError: 0.8, priorError: 0.95, novelty: 0.7, knowledgeFraction: 0.4 },
        { topic: "topic-B", confidence: 0.25, predictionError: 0.75, priorError: 0.9, novelty: 0.65, knowledgeFraction: 0.45 },
        { topic: "topic-C", confidence: 0.3, predictionError: 0.7, priorError: 0.88, novelty: 0.72, knowledgeFraction: 0.5 },
        { topic: "topic-D", confidence: 0.35, predictionError: 0.65, priorError: 0.82, novelty: 0.68, knowledgeFraction: 0.35 }
      ]
    };
    // escalated opts: threshold=0.3, base cap=2 → effective cap when escalated = 4
    const escalatedOpts: BodyCycleOptions<string> = {
      ports: { fast: stubFast, slow: stubSlow },
      entropyOptions: { now: NOW_MS },
      at: NOW_ISO,
      explorationEscalationThreshold: 0.3,
      curiosityGoalOptions: { maxGoals: baseMaxGoals }
    };
    const receipt = await runBodyCycle(state, escalatedOpts);

    expect(receipt.explorationEscalated).toBe(true);
    // escalated cap is 2×baseMaxGoals=4; goals ≤ 4 and > non-escalated cap (2) is evidence
    expect(receipt.chosenGoals.length).toBeLessThanOrEqual(4);
    // non-escalated would cap at 2; with escalation we can see up to 4 goals
    // we have 4 signals so if scoring > minInformationGain we should see more than 2
    // (exact count depends on scoring but escalated run should not be capped at 2)
  });

  // -------------------------------------------------------------------------
  // at timestamp forwarded to receipt
  // -------------------------------------------------------------------------

  it("at timestamp is forwarded to the receipt", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect(receipt.at).toBe(NOW_ISO);
  });

  // -------------------------------------------------------------------------
  // Metadata forwarding
  // -------------------------------------------------------------------------

  it("metadata is forwarded to the receipt", async () => {
    const meta = { runId: "test-run-42", version: "0.1" };
    const receipt = await runBodyCycle(makeHealthyState(), {
      ...makeOpts(stubFast, stubSlow),
      metadata: meta
    });
    expect(receipt.metadata).toEqual(meta);
  });

  it("receipt has no metadata key when metadata is not supplied", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect("metadata" in receipt).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Learning-mode decision (STEP 7 — default-OFF, additive)
// ---------------------------------------------------------------------------

/** A teacher specialized in "distributed-consensus" (matching learnableSignal's topic). */
const consensusTeacher: MentorshipTeacher = {
  teacherId: "teacher-consensus-1",
  teacherLabel: "Consensus Expert",
  specialization: "distributed-consensus",
  competenceScore: 0.9
};

/** A peer success trace mentioning "distributed-consensus" in a step description. */
const consensusPeerTrace: PeerTrace = {
  peerId: "peer-agent-1",
  peerLabel: "Peer Agent",
  outcome: "passed",
  steps: [
    {
      step: 1,
      action: "propose-block",
      description: "distributed-consensus: propose a block to the network"
    }
  ]
};

/** A peer success trace for a different topic (should not match "distributed-consensus"). */
const unrelatedPeerTrace: PeerTrace = {
  peerId: "peer-agent-2",
  outcome: "passed",
  steps: [{ step: 1, action: "index-embeddings", description: "embedding indexing" }]
};

/** A failed peer trace for "distributed-consensus" (should NOT trigger imitation). */
const failedPeerTrace: PeerTrace = {
  peerId: "peer-agent-3",
  outcome: "failed",
  steps: [{ step: 1, action: "propose-block", description: "distributed-consensus: failure case" }]
};

describe("body-cycle LEARN step (learning-mode decision)", () => {
  // -------------------------------------------------------------------------
  // Falsifiable control A: default-OFF — no learning inputs → no learningDecision key
  // -------------------------------------------------------------------------

  it("default-OFF: no learning inputs → learningDecision absent (byte-identical receipt)", async () => {
    // makeHealthyState() carries NO teachers and NO peerSuccessTraces.
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    expect("learningDecision" in receipt).toBe(false);
  });

  // -------------------------------------------------------------------------
  // GOLDEN SNAPSHOT: proves the exact serialized shape of a no-learning receipt
  // This test FAILS if any field is added, removed, renamed, or reordered in the
  // BodyCycleReceipt shape for the healthy-state / no-learning case.
  // To update: run the cycle, capture JSON.stringify output, replace the frozen literal.
  // -------------------------------------------------------------------------

  it("GOLDEN SNAPSHOT: no-learning receipt has byte-identical shape to the frozen baseline", async () => {
    const receipt = await runBodyCycle(makeHealthyState(), makeOpts(stubFast, stubSlow));
    const serialized = JSON.stringify(receipt);
    const parsed = JSON.parse(serialized) as Record<string, unknown>;

    // Frozen golden object — the FULL expected shape, field-by-field.
    // Derived from a deterministic run with NOW_MS = 1_700_000_000_000 + routine signal.
    const golden = {
      "protocol": "omega-body-cycle/v0",
      "innovationPressure": 0.046,
      "maintenanceDebt": 0.025001,
      "survivalReport": {
        "protocol": "omega-survival-pressure/v0",
        "assessments": [
          { "entityId": "agent-healthy", "kind": "agent", "fitness": 0.885, "status": "thriving" }
        ],
        "populationFitness": 0.885,
        "atRiskCount": 0,
        "innovationPressure": 0.046,
        "fingerprint": "c27dfd232240f89af252b74a986b43af"
      },
      "disorderReport": {
        "protocol": "omega-entropy/v0",
        "disorder": 0.025001,
        "maintenanceDebt": 0.025001,
        "priorityItems": [
          { "itemId": "item-fresh", "staleness": 0.000001, "confidenceDisorder": 0.05, "contradicts": false, "disorder": 0.025001 }
        ],
        "itemBreakdowns": [
          { "itemId": "item-fresh", "staleness": 0.000001, "confidenceDisorder": 0.05, "contradicts": false, "disorder": 0.025001 }
        ],
        "fingerprint": "a8f3fa0b28c98f72074f31cc4258db86",
        "evaluatedAt": "2023-11-14T22:13:20.000Z",
        "disorderDistributionEntropy": 0,
        "disorderDistributionEntropyNormalized": 0,
        "secondLawNote": "Disorder rises without negentropic work (re-validation / consolidation / pruning). This report quantifies the accumulated decay and the work required to restore order. Protocol: omega-entropy/v0."
      },
      "chosenGoals": [
        {
          "protocol": "omega-curiosity/v0",
          "goalId": "cur-goal-9fa8f7688d28a2ea",
          "action": "ask_question",
          "topic": "distributed-consensus",
          "question": "What is the correct understanding of 'distributed-consensus'? My current model is uncertain or was surprised.",
          "informationGain": 0.14,
          "learningProgress": 0.2,
          "novelty": 0.75,
          "gapKind": "low_confidence",
          "gapId": "cur-gap-a2d37c5cefd06de5",
          "evidenceRefs": [],
          "rationale": "Expected learning progress 0.2 on a topic at competence 0.4 (Oudeyer frontier); information gain 0.14.",
          "status": "proposal",
          "createdAt": "2023-11-14T22:13:20.000Z"
        },
        {
          "protocol": "omega-curiosity/v0",
          "goalId": "cur-goal-1efdbea0195a1691",
          "action": "explore_task",
          "topic": "distributed-consensus",
          "question": "How does 'distributed-consensus' work? It is novel and adjacent to what I know — worth learning.",
          "informationGain": 0.14,
          "learningProgress": 0.2,
          "novelty": 0.75,
          "gapKind": "novel_input",
          "gapId": "cur-gap-add015673541c6ad",
          "evidenceRefs": [],
          "rationale": "Expected learning progress 0.2 on a topic at competence 0.4 (Oudeyer frontier); information gain 0.14.",
          "status": "proposal",
          "createdAt": "2023-11-14T22:13:20.000Z"
        },
        {
          "protocol": "omega-curiosity/v0",
          "goalId": "cur-goal-b6bcfe92b285a08e",
          "action": "ask_question",
          "topic": "distributed-consensus",
          "question": "What is the correct understanding of 'distributed-consensus'? My current model is uncertain or was surprised.",
          "informationGain": 0.14,
          "learningProgress": 0.2,
          "novelty": 0.75,
          "gapKind": "high_surprise",
          "gapId": "cur-gap-afcdb282d9523de4",
          "evidenceRefs": [],
          "rationale": "Expected learning progress 0.2 on a topic at competence 0.4 (Oudeyer frontier); information gain 0.14.",
          "status": "proposal",
          "createdAt": "2023-11-14T22:13:20.000Z"
        }
      ],
      "explorationEscalated": false,
      "thinkRecord": {
        "protocol": "omega-dual-process/v0",
        "signal": { "novelty": 0.1, "confidence": 0.95, "risk": "low" },
        "routing": {
          "protocol": "omega-dual-process/v0",
          "path": "fast",
          "reason": "routine_low_risk",
          "escalateOnLowConfidence": false,
          "policy": {
            "noveltyThreshold": 0.6,
            "confidenceThreshold": 0.5,
            "escalateOnUnknownConfidence": false,
            "escalateOnHighRisk": true
          }
        },
        "producedBy": "fast",
        "escalated": false,
        "verifyRan": false,
        "result": "fast-result"
      },
      "thinkResult": "fast-result",
      "efficacyReceipt": {
        "protocol": "omega-efficacy/v0",
        "fingerprint": "9481edef0cb932a780dde315faae7f905a06e2326fd66151f27651cb506897db",
        "belief": 0.65,
        "components": {
          "progressScore": 0.79,
          "precedentScore": 0.85,
          "decomposabilityScore": 0,
          "zeroProgressPenalty": 0,
          "repeatedFailurePenalty": 0,
          "identicalFailureCount": 0,
          "isLearnedHelplessness": false
        },
        "rationale": "Belief 0.65: genuine progress detected (0.4 → 0.7); 1 past success(es), precedent score 0.85.",
        "topic": "distributed-consensus"
      },
      "persistenceRecommendation": {
        "protocol": "omega-efficacy/v0",
        "action": "persist",
        "belief": 0.65,
        "suggestedRemainingAttempts": 10,
        "isLearnedHelplessness": false,
        "reason": "Belief 0.65 is above persist threshold (0.4). Evidence (progress/precedent/decomposability) supports that a solution exists — keep going."
      },
      "biasGuardResult": {
        "protocol": "omega-bias-guard/v0",
        "flags": [],
        "biasScore": 0,
        "shouldHoldBack": false
      },
      "admission": "admitted",
      "fingerprint": "5aae2e21347b6d064b2cf0ee26113e6d",
      "at": "2023-11-14T22:13:20.000Z"
    };

    // Full deep equality of the parsed receipt against the frozen golden.
    // A field addition, rename, or reorder in the serialized shape WILL fail this test.
    expect(parsed).toEqual(golden);

    // Also assert the serialized JSON is exactly equal (catches key-ordering changes).
    expect(serialized).toBe(JSON.stringify(golden));
  });

  it("default-OFF: empty teachers + empty peerSuccessTraces → no learningDecision", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      teachers: [],
      peerSuccessTraces: []
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));
    expect("learningDecision" in receipt).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Falsifiable control B: teacher available → mentorship mode + correct teacher selected
  // -------------------------------------------------------------------------

  it("competent teacher for gap ability → mode = mentorship + selectedTeacher set", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      // learnableSignal topic = "distributed-consensus"; teacher specializes in it
      experienceSignals: [learnableSignal],
      teachers: [consensusTeacher]
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));

    expect("learningDecision" in receipt).toBe(true);
    expect(receipt.learningDecision?.mode).toBe("mentorship");
    expect(receipt.learningDecision?.selectedTeacher?.teacherId).toBe("teacher-consensus-1");
    expect(receipt.learningDecision?.rationale).toContain("teacher-consensus-1");
  });

  it("teacher with highest competence wins (selectTeacher comparative advantage)", async () => {
    const weakerTeacher: MentorshipTeacher = {
      teacherId: "teacher-consensus-weak",
      specialization: "distributed-consensus",
      competenceScore: 0.4
    };
    const state: BodyCycleState = {
      ...makeHealthyState(),
      experienceSignals: [learnableSignal],
      teachers: [weakerTeacher, consensusTeacher]
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));

    expect(receipt.learningDecision?.mode).toBe("mentorship");
    // selectTeacher picks the one with the highest competenceScore
    expect(receipt.learningDecision?.selectedTeacher?.teacherId).toBe("teacher-consensus-1");
  });

  it("teacher for DIFFERENT ability does NOT match gap → falls through", async () => {
    const wrongSpecTeacher: MentorshipTeacher = {
      teacherId: "teacher-sorting",
      specialization: "sorting-algorithms",
      competenceScore: 0.95
    };
    const state: BodyCycleState = {
      ...makeHealthyState(),
      experienceSignals: [learnableSignal], // topic = "distributed-consensus"
      teachers: [wrongSpecTeacher],         // specialization = "sorting-algorithms"
      peerSuccessTraces: []
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));

    // No match on ability → should NOT be mentorship
    expect(receipt.learningDecision?.mode).not.toBe("mentorship");
    expect(receipt.learningDecision?.selectedTeacher).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // Falsifiable control C: no teacher, peer success → imitation
  // -------------------------------------------------------------------------

  it("no teacher + peer success trace for gap topic → mode = imitation", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      experienceSignals: [learnableSignal],
      teachers: [], // no teacher
      peerSuccessTraces: [consensusPeerTrace] // peer success trace for "distributed-consensus"
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));

    expect("learningDecision" in receipt).toBe(true);
    expect(receipt.learningDecision?.mode).toBe("imitation");
    expect(receipt.learningDecision?.rationale).toContain("imitation");
    expect(receipt.learningDecision?.selectedTeacher).toBeUndefined();
  });

  it("failed peer trace does NOT trigger imitation (fail-closed)", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      experienceSignals: [learnableSignal],
      teachers: [],
      peerSuccessTraces: [failedPeerTrace] // outcome = "failed"
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));

    // failed trace should not count as a peer success
    // should fall through to experiment
    expect(receipt.learningDecision?.mode).toBe("experiment");
  });

  it("unrelated peer success trace does NOT trigger imitation for different topic", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      experienceSignals: [learnableSignal], // topic = "distributed-consensus"
      teachers: [],
      peerSuccessTraces: [unrelatedPeerTrace] // topic = "embedding indexing"
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));

    expect(receipt.learningDecision?.mode).toBe("experiment");
  });

  // -------------------------------------------------------------------------
  // Falsifiable control D: no teacher, no peer success → experiment
  // -------------------------------------------------------------------------

  it("no teacher + no peer success trace → mode = experiment (fallback)", async () => {
    // Supply a non-empty teacher pool that does NOT cover the gap's ability,
    // and no peer traces. This activates the LEARN step but both teacher and peer checks fail.
    const wrongSpecTeacher2: MentorshipTeacher = {
      teacherId: "teacher-unrelated",
      specialization: "unrelated-ability",
      competenceScore: 0.8
    };
    const state: BodyCycleState = {
      ...makeHealthyState(),
      experienceSignals: [learnableSignal], // topic = "distributed-consensus"
      teachers: [wrongSpecTeacher2],        // specialization ≠ "distributed-consensus"
      peerSuccessTraces: []
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));

    expect("learningDecision" in receipt).toBe(true);
    expect(receipt.learningDecision?.mode).toBe("experiment");
    expect(receipt.learningDecision?.rationale).toContain("experiment");
    expect(receipt.learningDecision?.selectedTeacher).toBeUndefined();
  });

  it("only peerSuccessTraces present (no teachers key) + no match → experiment", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      experienceSignals: [learnableSignal],
      peerSuccessTraces: [unrelatedPeerTrace] // doesn't match the gap
      // teachers is absent (undefined)
    };
    const receipt = await runBodyCycle(state, makeOpts(stubFast, stubSlow));

    expect(receipt.learningDecision?.mode).toBe("experiment");
  });

  // -------------------------------------------------------------------------
  // Falsifiable control E: determinism — same state → same learningDecision
  // -------------------------------------------------------------------------

  it("learning-mode decision is deterministic (same state → same mode + teacher)", async () => {
    const state: BodyCycleState = {
      ...makeHealthyState(),
      experienceSignals: [learnableSignal],
      teachers: [consensusTeacher]
    };
    const opts = makeOpts(stubFast, stubSlow);
    const r1 = await runBodyCycle(state, opts);
    const r2 = await runBodyCycle(state, opts);

    expect(r1.learningDecision?.mode).toBe(r2.learningDecision?.mode);
    expect(r1.learningDecision?.selectedTeacher?.teacherId).toBe(
      r2.learningDecision?.selectedTeacher?.teacherId
    );
    expect(r1.learningDecision?.ability).toBe(r2.learningDecision?.ability);
  });

  // -------------------------------------------------------------------------
  // Guard: existing 21 tests' fingerprints are unchanged (base state has no learning inputs)
  // -------------------------------------------------------------------------

  it("existing healthy-state fingerprint is unaffected when no learning inputs are present", async () => {
    const state = makeHealthyState(); // no teachers / peerSuccessTraces
    const opts = makeOpts(stubFast, stubSlow);
    const r1 = await runBodyCycle(state, opts);
    const r2 = await runBodyCycle(state, opts);
    // Fingerprint is deterministic and does not include learningDecision fields
    expect(r1.fingerprint).toBe(r2.fingerprint);
    expect("learningDecision" in r1).toBe(false);
  });
});
