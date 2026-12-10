import { describe, expect, it } from "vitest";
import {
  OMEGA_SOCIETY_EVOLUTION_PROTOCOL,
  seedSociety,
  evolveSociety,
  societyFitness,
  type SocietyMember,
  type WorkflowStep,
  type MemberRoundOutcome,
  type Society,
} from "./society-evolution.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GOAL = "Build a reliable distributed data pipeline for real-time analytics";

const WORKERS: readonly SocietyMember[] = [
  {
    id: "agent:ingestor",
    name: "Ingestor",
    role: "data-ingestion",
    capabilities: "stream ingestion kafka connector",
    taskTypes: ["ingest"],
    proficiencyLevel: 0.6,
  },
  {
    id: "agent:transformer",
    name: "Transformer",
    role: "data-transformation",
    capabilities: "transform normalize enrich schema",
    taskTypes: ["transform"],
    proficiencyLevel: 0.7,
  },
  {
    id: "agent:loader",
    name: "Loader",
    role: "data-loading",
    capabilities: "load persist storage write",
    taskTypes: ["load"],
    proficiencyLevel: 0.5,
  },
];

const WORKFLOW: readonly WorkflowStep[] = [
  { step: 1, memberId: "agent:ingestor", task: "ingest" },
  { step: 2, memberId: "agent:transformer", task: "transform" },
  { step: 3, memberId: "agent:loader", task: "load" },
];

/** All succeeded round — maximum fitness. */
const ROUND_ALL_SUCCESS: readonly MemberRoundOutcome[] = [
  { memberId: "agent:ingestor", taskType: "ingest", succeeded: true, sampleSize: 5 },
  { memberId: "agent:transformer", taskType: "transform", succeeded: true, sampleSize: 5 },
  { memberId: "agent:loader", taskType: "load", succeeded: true, sampleSize: 5 },
];

/** Partial success — loader is weak. */
const ROUND_LOADER_WEAK: readonly MemberRoundOutcome[] = [
  { memberId: "agent:ingestor", taskType: "ingest", succeeded: true, sampleSize: 5 },
  { memberId: "agent:transformer", taskType: "transform", succeeded: true, sampleSize: 5 },
  {
    memberId: "agent:loader",
    taskType: "load",
    succeeded: false,
    sampleSize: 5,
    lessonLearned: {
      claim: "Write batching reduces load failures",
      rationale: "Batching smooths spikes that cause write failures",
      scope: ["load", "storage"],
      sourceExperience: "run:loader-round-1",
    },
  },
];

/** Round where ingestor also learns a lesson. */
const ROUND_WITH_LEARNINGS: readonly MemberRoundOutcome[] = [
  {
    memberId: "agent:ingestor",
    taskType: "ingest",
    succeeded: true,
    sampleSize: 3,
    lessonLearned: {
      claim: "Backpressure signals prevent queue overflow",
      rationale: "Applying backpressure at source reduces downstream failures",
      scope: ["ingest", "stream"],
      sourceExperience: "run:ingestor-round-2",
    },
  },
  { memberId: "agent:transformer", taskType: "transform", succeeded: true, sampleSize: 3 },
  { memberId: "agent:loader", taskType: "load", succeeded: false, sampleSize: 3 },
];

// ---------------------------------------------------------------------------
// seedSociety
// ---------------------------------------------------------------------------

describe("seedSociety — builds an initial society from workers + goal + workflow", () => {
  it("carries the protocol constant", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "test-society-seed",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    expect(society.protocol).toBe(OMEGA_SOCIETY_EVOLUTION_PROTOCOL);
    expect(society.protocol).toBe("omega-society-evolution/v0");
  });

  it("assigns the shared goal to all members", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "test-goal",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    expect(society.goal).toBe(GOAL);
  });

  it("includes all workers as members", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "test-members",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    expect(society.members).toHaveLength(WORKERS.length);
    const ids = society.members.map((m) => m.id);
    for (const w of WORKERS) {
      expect(ids).toContain(w.id);
    }
  });

  it("assigns roles from the workflow to members", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "test-roles",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const ingestor = society.members.find((m) => m.id === "agent:ingestor");
    expect(ingestor?.role).toBe("ingest");
    const transformer = society.members.find((m) => m.id === "agent:transformer");
    expect(transformer?.role).toBe("transform");
  });

  it("orders the workflow by step number", () => {
    // Pass workflow in reversed order — should be reordered.
    const reversedWorkflow: readonly WorkflowStep[] = [...WORKFLOW].reverse();
    const society = seedSociety(GOAL, WORKERS, reversedWorkflow, {
      societyId: "test-ordering",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    expect(society.workflow[0]?.step).toBe(1);
    expect(society.workflow[1]?.step).toBe(2);
    expect(society.workflow[2]?.step).toBe(3);
  });

  it("attaches a shared knowledge ledger (collective consciousness starts empty)", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "test-ledger",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    expect(society.ledger).toBeDefined();
    expect(society.ledger.list()).toHaveLength(0);
  });

  it("is deterministic: same inputs → same societyId (no override)", () => {
    const s1 = seedSociety(GOAL, WORKERS, WORKFLOW);
    const s2 = seedSociety(GOAL, WORKERS, WORKFLOW);
    expect(s1.societyId).toBe(s2.societyId);
  });

  it("accepts explicit societyId override", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, { societyId: "my-custom-id" });
    expect(society.societyId).toBe("my-custom-id");
  });

  it("throws when the worker list is empty (fail-closed)", () => {
    expect(() => seedSociety(GOAL, [], WORKFLOW)).toThrow(/empty roster/);
  });

  it("throws when the workflow is empty (fail-closed)", () => {
    expect(() => seedSociety(GOAL, WORKERS, [])).toThrow(/empty workflow/);
  });

  it("throws when a workflow step references an unknown memberId", () => {
    const badWorkflow: readonly WorkflowStep[] = [
      ...WORKFLOW,
      { step: 4, memberId: "agent:ghost", task: "haunt" },
    ];
    expect(() => seedSociety(GOAL, WORKERS, badWorkflow)).toThrow(/unknown memberId/);
  });

  it("throws when the goal is empty", () => {
    expect(() => seedSociety("", WORKERS, WORKFLOW)).toThrow(/goal/);
  });
});

// ---------------------------------------------------------------------------
// evolveSociety — shared learnings
// ---------------------------------------------------------------------------

describe("evolveSociety — STEP 1: learnings shared into the collective ledger", () => {
  it("contributes round lessons to the shared ledger (collective consciousness grows)", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-learnings-1",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_LOADER_WEAK, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // The loader had a lessonLearned → should appear in sharedLessons.
    expect(proposal.sharedLessons).toHaveLength(1);
    expect(proposal.sharedLessons[0]?.claim).toContain("batching");
  });

  it("accumulates multiple member lessons when multiple members learned in the round", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-learnings-2",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_WITH_LEARNINGS, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // Ingestor had a lesson.
    expect(proposal.sharedLessons.length).toBeGreaterThanOrEqual(1);
    const claims = proposal.sharedLessons.map((l) => l.claim);
    expect(claims.some((c) => c.includes("Backpressure"))).toBe(true);
  });

  it("lessons in the ledger persist: society.ledger grows after evolution", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-ledger-persist",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    evolveSociety(society, ROUND_LOADER_WEAK, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // The ledger on the society object should now have lessons.
    expect(society.ledger.list().length).toBeGreaterThan(0);
  });

  it("no lessons are shared when no outcome carries a lessonLearned", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-no-lessons",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
    });

    expect(proposal.sharedLessons).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// evolveSociety — role re-optimization
// ---------------------------------------------------------------------------

describe("evolveSociety — STEP 2: roles re-optimize by comparative advantage", () => {
  it("produces a roleOptimization proposal (from society-optimization.ts)", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-roles-1",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // roleOptimization is always present and always a proposal.
    expect(proposal.roleOptimization).toBeDefined();
    expect(proposal.roleOptimization.applied).toBe(false);
    expect(proposal.roleOptimization.rollbackRef).toMatch(/^restore-allocation:\/\//);
  });

  it("reassignment proposed when a better-fit member exists for a task type", () => {
    // Round where transformer unexpectedly handles ingest better than ingestor.
    const mixedRound: readonly MemberRoundOutcome[] = [
      { memberId: "agent:ingestor", taskType: "ingest", succeeded: false, sampleSize: 5 },
      { memberId: "agent:transformer", taskType: "ingest", succeeded: true, sampleSize: 5 },
      { memberId: "agent:transformer", taskType: "transform", succeeded: true, sampleSize: 5 },
      { memberId: "agent:loader", taskType: "load", succeeded: true, sampleSize: 5 },
    ];

    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-reassign",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, mixedRound, {
      at: "2026-01-02T00:00:00.000Z",
      minSampleSize: 1,
    });

    // transformer should be proposed for ingest (better fitness).
    const ingestReassignment = proposal.roleOptimization.reassignments.find(
      (r) => r.taskType === "ingest"
    );
    expect(ingestReassignment?.toAgentId).toBe("agent:transformer");
  });

  it("no reassignment when every incumbent already holds comparative advantage", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-no-reassign",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // All succeed, no other member competes → no reassignments.
    expect(proposal.roleOptimization.reassignments).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// evolveSociety — capability gap → tool need
// ---------------------------------------------------------------------------

describe("evolveSociety — STEP 3: missing capability → tool-forge proposal", () => {
  it("generates a toolNeed proposal when a member declares a gap: capability", () => {
    const workersWithGap: readonly SocietyMember[] = [
      ...WORKERS,
      {
        id: "agent:monitor",
        name: "Monitor",
        role: "monitoring",
        capabilities: "gap:anomaly_detection observability",
        taskTypes: ["monitor"],
      },
    ];
    const workflowWithMonitor: readonly WorkflowStep[] = [
      ...WORKFLOW,
      { step: 4, memberId: "agent:monitor", task: "monitor" },
    ];

    const society = seedSociety(GOAL, workersWithGap, workflowWithMonitor, {
      societyId: "evo-gap-1",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
    });

    expect(proposal.toolNeed).toBeDefined();
    expect(proposal.toolNeed?.gap.capability).toBe("anomaly_detection");
    expect(proposal.toolNeed?.applied).toBe(false);
    expect(proposal.toolNeed?.verified).toBe(false);
    expect(proposal.toolNeed?.status).toBe("proposed");
  });

  it("generates a toolNeed when a task type fails and no member covers it", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-gap-uncovered",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const roundWithUncoveredFailure: readonly MemberRoundOutcome[] = [
      ...ROUND_ALL_SUCCESS,
      { memberId: "agent:loader", taskType: "notify", succeeded: false, sampleSize: 2 },
    ];

    const proposal = evolveSociety(society, roundWithUncoveredFailure, {
      at: "2026-01-02T00:00:00.000Z",
    });

    expect(proposal.toolNeed).toBeDefined();
    expect(proposal.toolNeed?.gap.capability).toBe("notify");
  });

  it("uses capabilityGapOverride when explicitly provided", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-gap-override",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
      capabilityGapOverride: {
        capability: "vector_search",
        reason: "Pipeline needs semantic retrieval but no member provides it.",
      },
    });

    expect(proposal.toolNeed).toBeDefined();
    expect(proposal.toolNeed?.gap.capability).toBe("vector_search");
  });

  it("toolNeed is undefined when no gap is detected and no override provided", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-no-gap",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
    });

    expect(proposal.toolNeed).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// evolveSociety — weak member → specialization flag
// ---------------------------------------------------------------------------

describe("evolveSociety — STEP 4: weak member → specialization flag (mentorship)", () => {
  it("flags the weakest member for specialization when below threshold", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-spec-1",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_LOADER_WEAK, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // Loader failed → fitness 0 < 0.45 threshold.
    expect(proposal.specializationMemberId).toBe("agent:loader");
    expect(proposal.specializationFlag).toBeDefined();
    expect(proposal.specializationFlag?.status).toBe("proposal");
    expect(proposal.specializationFlag?.provenance.source).toBe("mentorship");
  });

  it("specialization candidate carries the correct ability (member's role)", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-spec-ability",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_LOADER_WEAK, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // The loader's role (from workflow) is "load".
    expect(proposal.specializationFlag?.provenance.ability).toBe("load");
  });

  it("no specialization flag when all members are above the threshold", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-spec-none",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
    });

    expect(proposal.specializationFlag).toBeUndefined();
    expect(proposal.specializationMemberId).toBeUndefined();
  });

  it("flags the WEAKEST member (lowest fitness) when multiple are below threshold", () => {
    const allWeakRound: readonly MemberRoundOutcome[] = [
      { memberId: "agent:ingestor", taskType: "ingest", succeeded: false, sampleSize: 3 },
      { memberId: "agent:transformer", taskType: "transform", succeeded: false, sampleSize: 3 },
      { memberId: "agent:loader", taskType: "load", succeeded: false, sampleSize: 3 },
    ];

    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-spec-weakest",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const proposal = evolveSociety(society, allWeakRound, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // All have fitness 0; tie-break by alphabetical id → "agent:ingestor" first.
    expect(proposal.specializationMemberId).toBe("agent:ingestor");
  });
});

// ---------------------------------------------------------------------------
// evolveSociety — proposal invariants
// ---------------------------------------------------------------------------

describe("evolveSociety — proposal invariants", () => {
  it("proposal is always applied:false (reversible)", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-applied-false",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
    });
    expect(proposal.applied).toBe(false);
  });

  it("carries the protocol constant and societyId", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "evo-proto",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const proposal = evolveSociety(society, ROUND_ALL_SUCCESS, {
      at: "2026-01-02T00:00:00.000Z",
    });
    expect(proposal.protocol).toBe(OMEGA_SOCIETY_EVOLUTION_PROTOCOL);
    expect(proposal.societyId).toBe("evo-proto");
    expect(proposal.goal).toBe(GOAL);
  });

  it("is deterministic: same society + same outcomes + same at → same fingerprint", () => {
    const opts = {
      societyId: "evo-det",
      seededAt: "2026-01-01T00:00:00.000Z",
    };
    const s1 = seedSociety(GOAL, WORKERS, WORKFLOW, opts);
    const s2 = seedSociety(GOAL, WORKERS, WORKFLOW, opts);

    const p1 = evolveSociety(s1, ROUND_LOADER_WEAK, { at: "2026-01-02T00:00:00.000Z" });
    const p2 = evolveSociety(s2, ROUND_LOADER_WEAK, { at: "2026-01-02T00:00:00.000Z" });

    expect(p1.fingerprint).toBe(p2.fingerprint);
  });
});

// ---------------------------------------------------------------------------
// societyFitness
// ---------------------------------------------------------------------------

describe("societyFitness — convergence metric rises across evolution rounds", () => {
  it("fitness is 1.0 when all members succeed in the round", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "fit-all-success",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const report = societyFitness(society, ROUND_ALL_SUCCESS);
    expect(report.fitness).toBe(1);
    expect(report.successfulOutcomes).toBe(3);
    expect(report.totalOutcomes).toBe(3);
    expect(report.regressing).toBeUndefined();
  });

  it("fitness is < 1.0 when a member fails", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "fit-partial",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const report = societyFitness(society, ROUND_LOADER_WEAK);
    expect(report.fitness).toBeLessThan(1);
    expect(report.fitness).toBeGreaterThan(0);
  });

  it("fitness is 0 when all members fail", () => {
    const allFail: readonly MemberRoundOutcome[] = WORKERS.map((w) => ({
      memberId: w.id,
      taskType: w.taskTypes[0] ?? "task",
      succeeded: false,
    }));
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "fit-zero",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const report = societyFitness(society, allFail);
    expect(report.fitness).toBe(0);
  });

  it("fitness rises across successive evolution rounds (society improves)", () => {
    // Simulate 3 rounds of increasing success.
    function makeRound(loaderSucceeds: boolean): readonly MemberRoundOutcome[] {
      return [
        { memberId: "agent:ingestor", taskType: "ingest", succeeded: true, sampleSize: 5 },
        { memberId: "agent:transformer", taskType: "transform", succeeded: true, sampleSize: 5 },
        { memberId: "agent:loader", taskType: "load", succeeded: loaderSucceeds, sampleSize: 5 },
      ];
    }

    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "fit-rising",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    const round1 = makeRound(false); // loader fails → fitness ~0.67
    const round2 = makeRound(true);  // all succeed → fitness 1.0

    const r1 = societyFitness(society, round1);
    const r2 = societyFitness(society, round2, r1.fitness);

    expect(r2.fitness).toBeGreaterThan(r1.fitness);
    // Round 2 is not regressing.
    expect(r2.regressing).toBeUndefined();
  });

  it("regression is detected when fitness drops vs prior round", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "fit-regress",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    // Prior round had fitness 1.0; this round loader fails → regression.
    const report = societyFitness(society, ROUND_LOADER_WEAK, 1.0);
    expect(report.regressing).toBe(true);
    expect(report.fitness).toBeLessThan(1.0);
  });

  it("returns zero fitness and empty lists when no outcomes provided", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "fit-empty",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const report = societyFitness(society, []);
    expect(report.fitness).toBe(0);
    expect(report.memberFitness).toHaveLength(0);
    expect(report.totalOutcomes).toBe(0);
  });

  it("carries the protocol constant and societyId", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "fit-proto",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const report = societyFitness(society, ROUND_ALL_SUCCESS);
    expect(report.protocol).toBe(OMEGA_SOCIETY_EVOLUTION_PROTOCOL);
    expect(report.societyId).toBe("fit-proto");
    expect(report.goal).toBe(GOAL);
  });

  it("per-member fitness reflects individual success rates", () => {
    const society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "fit-per-member",
      seededAt: "2026-01-01T00:00:00.000Z",
    });
    const report = societyFitness(society, ROUND_LOADER_WEAK);

    const memberById = Object.fromEntries(
      report.memberFitness.map((mf) => [mf.memberId, mf.fitness])
    );

    // Ingestor and transformer succeeded.
    expect(memberById["agent:ingestor"]).toBe(1);
    expect(memberById["agent:transformer"]).toBe(1);
    // Loader failed.
    expect(memberById["agent:loader"]).toBe(0);
  });

  it("fitness is weighted by sampleSize (larger samples dominate)", () => {
    const heavyLoaderFail: readonly MemberRoundOutcome[] = [
      { memberId: "agent:ingestor", taskType: "ingest", succeeded: true, sampleSize: 1 },
      { memberId: "agent:loader", taskType: "load", succeeded: false, sampleSize: 100 },
    ];

    const society = seedSociety(
      GOAL,
      WORKERS.slice(0, 2),
      WORKFLOW.slice(0, 2),
      { societyId: "fit-weighted", seededAt: "2026-01-01T00:00:00.000Z" }
    );

    const report = societyFitness(society, heavyLoaderFail);
    // 1 success / 101 total ≈ 0.0099
    expect(report.fitness).toBeLessThan(0.02);
  });
});

// ---------------------------------------------------------------------------
// Full seed → evolve → fitness arc
// ---------------------------------------------------------------------------

describe("full arc: seed → evolve → fitness across two rounds", () => {
  it("a two-round arc shows fitness improving after evolution addresses weaknesses", () => {
    const society: Society = seedSociety(GOAL, WORKERS, WORKFLOW, {
      societyId: "arc-full",
      seededAt: "2026-01-01T00:00:00.000Z",
    });

    // Round 1: loader fails.
    const round1Outcomes = ROUND_LOADER_WEAK;
    const fit1 = societyFitness(society, round1Outcomes);

    // Evolve: share lessons, re-optimize roles, detect tool need, flag specialization.
    const proposal1 = evolveSociety(society, round1Outcomes, {
      at: "2026-01-02T00:00:00.000Z",
    });

    // Proposal is a reversible, unapplied plan.
    expect(proposal1.applied).toBe(false);
    // Lesson from loader was shared.
    expect(proposal1.sharedLessons.length).toBeGreaterThan(0);
    // Role optimization is present.
    expect(proposal1.roleOptimization.applied).toBe(false);

    // Round 2: after "applying" learnings conceptually — loader succeeds.
    const round2Outcomes = ROUND_ALL_SUCCESS;
    const fit2 = societyFitness(society, round2Outcomes, fit1.fitness);

    // Fitness rose from round 1 to round 2.
    expect(fit2.fitness).toBeGreaterThan(fit1.fitness);
    expect(fit2.regressing).toBeUndefined();
  });
});

describe("evolution boundaries (a regression here changes who gets mentored and when a tool is forged)", () => {
  const seed = (id: string) => seedSociety(GOAL, WORKERS, WORKFLOW, { societyId: id, seededAt: "2026-01-01T00:00:00.000Z" });

  it("a failed outcome on a task type some member covers proposes no tool: only UNCOVERED types are capability gaps", () => {
    const proposal = evolveSociety(seed("evo-covered-fail"), ROUND_LOADER_WEAK, { at: "2026-01-02T00:00:00.000Z" });
    // loader failed on "load", which the loader's taskTypes cover.
    expect(proposal.toolNeed).toBeUndefined();
    expect(proposal.specializationMemberId).toBe("agent:loader");
  });

  it("a member exactly at specializationThreshold is not flagged; just below it is", () => {
    const half: readonly MemberRoundOutcome[] = [
      ...ROUND_ALL_SUCCESS.slice(0, 2),
      { memberId: "agent:loader", taskType: "load", succeeded: true },
      { memberId: "agent:loader", taskType: "load", succeeded: false },
    ];
    const at = { at: "2026-01-02T00:00:00.000Z" };
    expect(evolveSociety(seed("evo-eq"), half, { ...at, specializationThreshold: 0.5 }).specializationMemberId).toBeUndefined();
    expect(evolveSociety(seed("evo-below"), half, { ...at, specializationThreshold: 0.51 }).specializationMemberId).toBe("agent:loader");
  });

  it("fitness equal to the prior fitness is not regressing; strictly lower is", () => {
    const s = seed("fit-equal");
    expect(societyFitness(s, ROUND_ALL_SUCCESS, 1).regressing).toBeUndefined();
    const half: readonly MemberRoundOutcome[] = [
      { memberId: "agent:ingestor", taskType: "ingest", succeeded: true },
      { memberId: "agent:loader", taskType: "load", succeeded: false },
    ];
    expect(societyFitness(s, half, 0.5).regressing).toBeUndefined();
    expect(societyFitness(s, half, 0.51).regressing).toBe(true);
  });
});
