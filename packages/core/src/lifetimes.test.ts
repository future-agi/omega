import { describe, expect, it } from "vitest";
import {
  OMEGA_LIFETIMES_PROTOCOL,
  carryForward,
  isCarriedKarma,
  isLifeRecord,
  lifetimeImprovement,
  lifeRecordFingerprint,
  nextLife,
  type ArchivedMistake,
  type CarriedKarma,
  type ConsolidatedMemory,
  type LifeKarma,
  type LifeRecord,
  type LifetimeImprovementReport,
  type NewLifeSeed,
  type PromotedSkill
} from "./lifetimes.js";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeMemory(capability: string, consolidatedAtLife: number): ConsolidatedMemory {
  return {
    capability,
    summary: `Learned ${capability} in life ${consolidatedAtLife}`,
    consolidatedAtLife,
    evidence: { source: `life-${consolidatedAtLife}` }
  };
}

function makeSkill(skill: string, promotedAtLife: number, promotedAtFitness: number): PromotedSkill {
  return { skill, promotedAtLife, promotedAtFitness, weightsRef: `echo-adapter://${skill}/v${promotedAtLife}` };
}

function makeMistake(mistakeId: string, archivedAtLife: number, cohortFingerprint = "cohort-fp-bad"): ArchivedMistake {
  return {
    mistakeId,
    description: `Known bad pattern: ${mistakeId}`,
    regressionReasons: ["net improvement below threshold", "catastrophic forgetting detected"],
    cohortFingerprint,
    baseModel: "base-model-v1",
    archivedAtLife
  };
}

function makeKarma(overrides: Partial<LifeKarma> = {}): LifeKarma {
  return {
    consolidatedMemory: overrides.consolidatedMemory ?? [],
    promotedSkills: overrides.promotedSkills ?? [],
    archivedMistakes: overrides.archivedMistakes ?? []
  };
}

function makeLife(
  opts: {
    lifeId: string;
    lifeIndex: number;
    outcome: LifeRecord["outcome"];
    fitnessScore: number;
    karma?: LifeKarma;
    priorStateFingerprint?: string;
  }
): LifeRecord {
  const karma = opts.karma ?? makeKarma();
  const fingerprint = lifeRecordFingerprint({
    lifeId: opts.lifeId,
    lifeIndex: opts.lifeIndex,
    outcome: opts.outcome,
    fitnessScore: opts.fitnessScore,
    karma
  });
  return {
    lifeId: opts.lifeId,
    fingerprint,
    lifeIndex: opts.lifeIndex,
    completedAt: `2026-06-${String(opts.lifeIndex + 1).padStart(2, "0")}T00:00:00.000Z`,
    outcome: opts.outcome,
    fitnessScore: opts.fitnessScore,
    evaluatedTaskCount: 10,
    karma,
    summary: `Life ${opts.lifeIndex}: ${opts.outcome} (fitness=${opts.fitnessScore})`,
    ...(opts.priorStateFingerprint !== undefined ? { priorStateFingerprint: opts.priorStateFingerprint } : {})
  };
}

// ---------------------------------------------------------------------------
// carryForward — viveka gate tests
// ---------------------------------------------------------------------------

describe("carryForward (viveka gate)", () => {
  // CONTROL 1: a promoted life with positive karma passes the gate and carries everything
  it("[control-1] promoted life with positive karma carries memories + skills + mistakes", () => {
    const life = makeLife({
      lifeId: "life-1",
      lifeIndex: 0,
      outcome: "promoted",
      fitnessScore: 0.8,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("citation-retrieval", 0), makeMemory("code-generation", 0)],
        promotedSkills: [makeSkill("tool-calling", 0, 0.8)],
        archivedMistakes: [makeMistake("bad-pattern-1", 0)]
      })
    });

    const carried = carryForward(life);

    expect(carried.protocol).toBe(OMEGA_LIFETIMES_PROTOCOL);
    expect(carried.fromLifeId).toBe("life-1");
    expect(carried.fromLifeIndex).toBe(0);

    // Positive karma carries
    expect(carried.carriedMemory).toHaveLength(2);
    expect(carried.carriedMemory.map((m) => m.capability)).toContain("citation-retrieval");
    expect(carried.carriedMemory.map((m) => m.capability)).toContain("code-generation");
    expect(carried.carriedSkills).toHaveLength(1);
    expect(carried.carriedSkills[0]!.skill).toBe("tool-calling");

    // Negative karma always carries
    expect(carried.carriedMistakes).toHaveLength(1);
    expect(carried.carriedMistakes[0]!.mistakeId).toBe("bad-pattern-1");

    // Nothing dropped
    expect(carried.droppedMemory).toHaveLength(0);
    expect(carried.droppedSkills).toHaveLength(0);

    // Rollback ref is the carried fingerprint
    expect(typeof carried.fingerprint).toBe("string");
    expect(carried.fingerprint.length).toBeGreaterThan(8);
  });

  // CONTROL 2: a rejected life's positive karma is GATED OUT; only negative karma carries
  it("[control-2] rejected life: positive karma gated out; archived mistakes still carry", () => {
    const life = makeLife({
      lifeId: "life-rejected",
      lifeIndex: 1,
      outcome: "rejected",
      fitnessScore: 0.4,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("summarization", 1)],
        promotedSkills: [makeSkill("tool-calling", 1, 0.4)],
        archivedMistakes: [makeMistake("regressed-pattern", 1)]
      })
    });

    // Default gate: promotedOnly=true
    const carried = carryForward(life);

    // Positive karma DROPPED
    expect(carried.carriedMemory).toHaveLength(0);
    expect(carried.carriedSkills).toHaveLength(0);
    expect(carried.droppedMemory).toHaveLength(1);
    expect(carried.droppedMemory[0]!.capability).toBe("summarization");
    expect(carried.droppedSkills).toHaveLength(1);

    // Negative karma always carries
    expect(carried.carriedMistakes).toHaveLength(1);
    expect(carried.carriedMistakes[0]!.mistakeId).toBe("regressed-pattern");

    expect(carried.reasons.some((r) => r.includes("rejected"))).toBe(true);
  });

  // CONTROL 3: aborted life — same gate behavior as rejected (no positive karma)
  it("[control-3] aborted life: positive karma gated out; mistakes carry", () => {
    const life = makeLife({
      lifeId: "life-abort",
      lifeIndex: 2,
      outcome: "aborted",
      fitnessScore: 0.1,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("routing", 2)],
        promotedSkills: [],
        archivedMistakes: [makeMistake("abort-mistake", 2)]
      })
    });

    const carried = carryForward(life);

    expect(carried.carriedMemory).toHaveLength(0);
    expect(carried.droppedMemory).toHaveLength(1);
    expect(carried.carriedMistakes).toHaveLength(1);
    expect(carried.carriedMistakes[0]!.mistakeId).toBe("abort-mistake");
  });

  // CONTROL 4: promoted life below fitness threshold — positive karma gated out
  it("[control-4] promoted life below minFitnessForPositiveKarma: positive karma dropped", () => {
    const life = makeLife({
      lifeId: "life-low-fitness",
      lifeIndex: 3,
      outcome: "promoted",
      fitnessScore: 0.2,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("memory-recall", 3)],
        promotedSkills: [makeSkill("memory-recall", 3, 0.2)],
        archivedMistakes: [makeMistake("low-fitness-mistake", 3)]
      })
    });

    const carried = carryForward(life, { minFitnessForPositiveKarma: 0.5 });

    // Below threshold: positive karma dropped
    expect(carried.carriedMemory).toHaveLength(0);
    expect(carried.carriedSkills).toHaveLength(0);
    expect(carried.droppedMemory).toHaveLength(1);

    // Mistakes still carry
    expect(carried.carriedMistakes).toHaveLength(1);

    expect(carried.reasons.some((r) => r.includes("below threshold"))).toBe(true);
  });

  // CONTROL 5: maxCarriedMemories cap drops the oldest memories
  it("[control-5] maxCarriedMemories cap: older memories dropped, newer retained", () => {
    const life = makeLife({
      lifeId: "life-cap-test",
      lifeIndex: 4,
      outcome: "promoted",
      fitnessScore: 0.9,
      karma: makeKarma({
        consolidatedMemory: [
          makeMemory("alpha", 0),   // oldest
          makeMemory("beta", 2),
          makeMemory("gamma", 4)    // newest
        ],
        promotedSkills: [],
        archivedMistakes: []
      })
    });

    const carried = carryForward(life, { maxCarriedMemories: 2 });

    expect(carried.carriedMemory).toHaveLength(2);
    // The two most recent (consolidatedAtLife 4 and 2) should be kept
    const keptCapabilities = carried.carriedMemory.map((m) => m.capability);
    expect(keptCapabilities).toContain("gamma");
    expect(keptCapabilities).toContain("beta");
    expect(keptCapabilities).not.toContain("alpha");

    expect(carried.droppedMemory).toHaveLength(1);
    expect(carried.droppedMemory[0]!.capability).toBe("alpha");
  });

  // CONTROL 6: maxCarriedSkills cap drops lower-fitness skills
  it("[control-6] maxCarriedSkills cap: lower-fitness skills dropped", () => {
    const life = makeLife({
      lifeId: "life-skill-cap",
      lifeIndex: 5,
      outcome: "promoted",
      fitnessScore: 0.85,
      karma: makeKarma({
        consolidatedMemory: [],
        promotedSkills: [
          makeSkill("weak-skill", 1, 0.3),
          makeSkill("strong-skill", 2, 0.9),
          makeSkill("medium-skill", 3, 0.6)
        ],
        archivedMistakes: []
      })
    });

    const carried = carryForward(life, { maxCarriedSkills: 2 });

    expect(carried.carriedSkills).toHaveLength(2);
    const keptSkills = carried.carriedSkills.map((s) => s.skill);
    expect(keptSkills).toContain("strong-skill");
    expect(keptSkills).toContain("medium-skill");
    expect(keptSkills).not.toContain("weak-skill");

    expect(carried.droppedSkills).toHaveLength(1);
    expect(carried.droppedSkills[0]!.skill).toBe("weak-skill");
  });

  // CONTROL 7: promoted life with promotedOnly=false DOES carry positive karma
  it("[control-7] promotedOnly=false allows aborted life positive karma to carry", () => {
    const life = makeLife({
      lifeId: "life-any-outcome",
      lifeIndex: 6,
      outcome: "lightweight",
      fitnessScore: 0.7,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("routing", 6)],
        promotedSkills: [makeSkill("routing", 6, 0.7)],
        archivedMistakes: []
      })
    });

    const carried = carryForward(life, { promotedOnly: false });

    expect(carried.carriedMemory).toHaveLength(1);
    expect(carried.carriedSkills).toHaveLength(1);
    expect(carried.droppedMemory).toHaveLength(0);
  });

  // CONTROL 8: reversibility — fingerprint is the rollback ref
  it("[control-8] carry-forward fingerprint is deterministic (rollback ref)", () => {
    const life = makeLife({
      lifeId: "life-det",
      lifeIndex: 0,
      outcome: "promoted",
      fitnessScore: 0.75,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("code-gen", 0)],
        promotedSkills: [makeSkill("code-gen", 0, 0.75)],
        archivedMistakes: [makeMistake("bad-1", 0)]
      })
    });

    const c1 = carryForward(life);
    const c2 = carryForward(life);

    // Deterministic — same fingerprint across two calls
    expect(c1.fingerprint).toBe(c2.fingerprint);
    // Fingerprint is a non-empty hex string
    expect(/^[0-9a-f]{64}$/.test(c1.fingerprint)).toBe(true);
  });

  // CONTROL 9: a life with no mistakes — empty mistakes array carries as empty
  it("[control-9] life with no archived mistakes — carriedMistakes is empty", () => {
    const life = makeLife({
      lifeId: "life-clean",
      lifeIndex: 0,
      outcome: "promoted",
      fitnessScore: 0.9,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("alpha", 0)],
        promotedSkills: [],
        archivedMistakes: []
      })
    });

    const carried = carryForward(life);
    expect(carried.carriedMistakes).toHaveLength(0);
  });

  it("isCarriedKarma guard accepts a valid CarriedKarma and rejects non-karma shapes", () => {
    const life = makeLife({ lifeId: "guard-test", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.5 });
    const carried = carryForward(life);
    expect(isCarriedKarma(carried)).toBe(true);
    expect(isCarriedKarma(null)).toBe(false);
    expect(isCarriedKarma({})).toBe(false);
    expect(isCarriedKarma({ protocol: OMEGA_LIFETIMES_PROTOCOL })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// nextLife — seeding a new iteration with carried wisdom
// ---------------------------------------------------------------------------

describe("nextLife", () => {
  // CONTROL 10: first life — no priors — genesis seed
  it("[control-10] first life (no priors): genesis seed with empty starting state", () => {
    const seed = nextLife([], [], "2026-06-01T00:00:00.000Z");

    expect(seed.protocol).toBe(OMEGA_LIFETIMES_PROTOCOL);
    expect(seed.lifeIndex).toBe(0);
    expect(seed.startingMemory).toHaveLength(0);
    expect(seed.startingSkills).toHaveLength(0);
    expect(seed.startingMistakes).toHaveLength(0);
    expect(seed.rollbackRef).toBe("omega-lifetimes:genesis");
    expect(seed.priorLifeIds).toHaveLength(0);
    expect(seed.summary).toContain("genesis");
  });

  // CONTROL 11: new life seeded with carried wisdom includes prior skills + memory
  it("[control-11] new life starts with prior carried memory + skills", () => {
    const life0 = makeLife({
      lifeId: "life-0",
      lifeIndex: 0,
      outcome: "promoted",
      fitnessScore: 0.7,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("citation-retrieval", 0)],
        promotedSkills: [makeSkill("tool-calling", 0, 0.7)],
        archivedMistakes: [makeMistake("bad-1", 0)]
      })
    });

    const carried0 = carryForward(life0);
    const seed = nextLife([life0], [carried0], "2026-06-02T00:00:00.000Z");

    expect(seed.lifeIndex).toBe(1);
    expect(seed.startingMemory).toHaveLength(1);
    expect(seed.startingMemory[0]!.capability).toBe("citation-retrieval");
    expect(seed.startingSkills).toHaveLength(1);
    expect(seed.startingSkills[0]!.skill).toBe("tool-calling");
    expect(seed.startingMistakes).toHaveLength(1);
    expect(seed.startingMistakes[0]!.mistakeId).toBe("bad-1");
    expect(seed.rollbackRef).toBe(carried0.fingerprint);
    expect(seed.priorLifeIds).toEqual(["life-0"]);
    expect(seed.summary).toContain("1 memory");
    expect(seed.summary).toContain("1 skill");
    expect(seed.summary).toContain("1 archived mistake");
  });

  // CONTROL 12: later life supersedes earlier for the same capability (merge rule)
  it("[control-12] later life's memory for same capability supersedes earlier", () => {
    const life0 = makeLife({
      lifeId: "life-0",
      lifeIndex: 0,
      outcome: "promoted",
      fitnessScore: 0.7,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("code-gen", 0)],
        promotedSkills: [makeSkill("code-gen", 0, 0.7)],
        archivedMistakes: []
      })
    });

    const life1 = makeLife({
      lifeId: "life-1",
      lifeIndex: 1,
      outcome: "promoted",
      fitnessScore: 0.85,
      karma: makeKarma({
        // Same capability, higher life index — should supersede
        consolidatedMemory: [makeMemory("code-gen", 1)],
        promotedSkills: [makeSkill("code-gen", 1, 0.85)],
        archivedMistakes: []
      })
    });

    const c0 = carryForward(life0);
    const c1 = carryForward(life1);
    const seed = nextLife([life0, life1], [c0, c1], "2026-06-03T00:00:00.000Z");

    // Only one memory for "code-gen" (deduplicated, later wins)
    expect(seed.startingMemory).toHaveLength(1);
    expect(seed.startingMemory[0]!.capability).toBe("code-gen");
    expect(seed.startingMemory[0]!.consolidatedAtLife).toBe(1); // later life wins

    // Same for skills
    expect(seed.startingSkills).toHaveLength(1);
    expect(seed.startingSkills[0]!.promotedAtLife).toBe(1); // later life wins
  });

  // CONTROL 13: mistakes from multiple lives union-merge (never forgotten)
  it("[control-13] archived mistakes from multiple lives union — never forgotten", () => {
    const life0 = makeLife({
      lifeId: "life-0",
      lifeIndex: 0,
      outcome: "rejected",
      fitnessScore: 0.3,
      karma: makeKarma({ archivedMistakes: [makeMistake("mistake-A", 0)] })
    });
    const life1 = makeLife({
      lifeId: "life-1",
      lifeIndex: 1,
      outcome: "rejected",
      fitnessScore: 0.25,
      karma: makeKarma({ archivedMistakes: [makeMistake("mistake-B", 1)] })
    });

    const c0 = carryForward(life0); // both rejected → only mistakes carry
    const c1 = carryForward(life1);

    const seed = nextLife([life0, life1], [c0, c1], "2026-06-04T00:00:00.000Z");

    // Both mistakes carry
    expect(seed.startingMistakes).toHaveLength(2);
    const mistakeIds = seed.startingMistakes.map((m) => m.mistakeId).sort();
    expect(mistakeIds).toEqual(["mistake-A", "mistake-B"]);

    // No positive karma from rejected lives
    expect(seed.startingMemory).toHaveLength(0);
    expect(seed.startingSkills).toHaveLength(0);
  });

  // CONTROL 14: duplicate mistake id is deduped (union, not multiset)
  it("[control-14] duplicate mistakeId deduped — archived once stays archived once", () => {
    const life0 = makeLife({
      lifeId: "life-dup-0",
      lifeIndex: 0,
      outcome: "rejected",
      fitnessScore: 0.4,
      karma: makeKarma({ archivedMistakes: [makeMistake("same-mistake", 0)] })
    });
    const life1 = makeLife({
      lifeId: "life-dup-1",
      lifeIndex: 1,
      outcome: "rejected",
      fitnessScore: 0.3,
      karma: makeKarma({ archivedMistakes: [makeMistake("same-mistake", 1)] })
    });

    const c0 = carryForward(life0);
    const c1 = carryForward(life1);
    const seed = nextLife([life0, life1], [c0, c1]);

    // Deduped — only one entry
    expect(seed.startingMistakes).toHaveLength(1);
    expect(seed.startingMistakes[0]!.mistakeId).toBe("same-mistake");
  });

  it("nextLife lifeIndex equals priorLives.length", () => {
    const lives = [
      makeLife({ lifeId: "l0", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.5 }),
      makeLife({ lifeId: "l1", lifeIndex: 1, outcome: "promoted", fitnessScore: 0.6 }),
      makeLife({ lifeId: "l2", lifeIndex: 2, outcome: "promoted", fitnessScore: 0.7 })
    ];
    const carried = lives.map((l) => carryForward(l));
    const seed = nextLife(lives, carried);
    expect(seed.lifeIndex).toBe(3);
    expect(seed.priorLifeIds).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// lifetimeImprovement — the rising competence curve
// ---------------------------------------------------------------------------

describe("lifetimeImprovement", () => {
  // CONTROL 15: strictly improving lives → rising curve, no regressions
  it("[control-15] strictly improving promoted lives → isRisingCurve=true, no regressions", () => {
    const lives: LifeRecord[] = [
      makeLife({ lifeId: "l0", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.4 }),
      makeLife({ lifeId: "l1", lifeIndex: 1, outcome: "promoted", fitnessScore: 0.6 }),
      makeLife({ lifeId: "l2", lifeIndex: 2, outcome: "promoted", fitnessScore: 0.8 })
    ];

    const report = lifetimeImprovement(lives);

    expect(report.protocol).toBe(OMEGA_LIFETIMES_PROTOCOL);
    expect(report.totalLives).toBe(3);
    expect(report.promotedLives).toBe(3);
    expect(report.isRisingCurve).toBe(true);
    expect(report.regressionAtLives).toHaveLength(0);
    expect(report.overallAverageFitness).toBeCloseTo((0.4 + 0.6 + 0.8) / 3, 6);
    // First promoted = 0.4, last promoted = 0.8 → delta = +0.4
    expect(report.firstToLastPromotedDelta).toBeCloseTo(0.4, 6);
    expect(report.summary).toContain("rising");
    expect(typeof report.fingerprint).toBe("string");
  });

  // CONTROL 16: a life that regresses → flagged, isRisingCurve=false
  it("[control-16] a promoted life that regresses → regressionAtLives populated, isRisingCurve=false", () => {
    const lives: LifeRecord[] = [
      makeLife({ lifeId: "l0", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.8 }),
      makeLife({ lifeId: "l1", lifeIndex: 1, outcome: "promoted", fitnessScore: 0.9 }),
      makeLife({ lifeId: "l2", lifeIndex: 2, outcome: "promoted", fitnessScore: 0.6 }) // regression!
    ];

    const report = lifetimeImprovement(lives);

    expect(report.isRisingCurve).toBe(false);
    expect(report.regressionAtLives).toContain(2);
    expect(report.promotedLives).toBe(3);
    expect(report.summary).toContain("regression");

    // The regression life's competence point should be flagged
    const regressPoint = report.competenceCurve.find((p) => p.lifeIndex === 2);
    expect(regressPoint).toBeDefined();
    expect(regressPoint!.isRegression).toBe(true);
    expect(regressPoint!.deltaFromPriorPromoted).toBeCloseTo(-0.3, 6);
  });

  // CONTROL 17: non-promoted lives (aborted/rejected) don't affect the rising curve check
  it("[control-17] aborted/rejected lives don't trigger false regression flags", () => {
    const lives: LifeRecord[] = [
      makeLife({ lifeId: "l0", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.7 }),
      makeLife({ lifeId: "l1", lifeIndex: 1, outcome: "rejected", fitnessScore: 0.3 }), // low but not promoted
      makeLife({ lifeId: "l2", lifeIndex: 2, outcome: "aborted", fitnessScore: 0.1 }),  // very low but aborted
      makeLife({ lifeId: "l3", lifeIndex: 3, outcome: "promoted", fitnessScore: 0.85 }) // next promotion is higher
    ];

    const report = lifetimeImprovement(lives);

    // Only promoted lives at indices 0 and 3 matter for the curve
    expect(report.isRisingCurve).toBe(true);
    expect(report.regressionAtLives).toHaveLength(0);

    // Rejected/aborted are NOT flagged as regressions
    const rejectedPoint = report.competenceCurve.find((p) => p.lifeIndex === 1);
    expect(rejectedPoint!.isRegression).toBe(false);
    const abortedPoint = report.competenceCurve.find((p) => p.lifeIndex === 2);
    expect(abortedPoint!.isRegression).toBe(false);
  });

  // CONTROL 18: empty lives → vacuously rising curve, no error
  it("[control-18] empty lives sequence → vacuously rising, no error", () => {
    const report = lifetimeImprovement([]);

    expect(report.totalLives).toBe(0);
    expect(report.promotedLives).toBe(0);
    expect(report.isRisingCurve).toBe(true);
    expect(report.regressionAtLives).toHaveLength(0);
    expect(report.competenceCurve).toHaveLength(0);
    expect(report.overallAverageFitness).toBe(0);
    expect(report.firstToLastPromotedDelta).toBeUndefined();
    expect(report.summary).toContain("vacuously");
  });

  // CONTROL 19: single life → no delta, no regression
  it("[control-19] single promoted life → no firstToLastPromotedDelta (need ≥2)", () => {
    const lives = [makeLife({ lifeId: "solo", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.65 })];
    const report = lifetimeImprovement(lives);

    expect(report.totalLives).toBe(1);
    expect(report.promotedLives).toBe(1);
    expect(report.isRisingCurve).toBe(true);
    expect(report.firstToLastPromotedDelta).toBeUndefined();
    expect(report.overallAverageFitness).toBeCloseTo(0.65, 6);
  });

  // CONTROL 20: deterministic — identical input → identical fingerprint
  it("[control-20] lifetimeImprovement is deterministic: same input → same fingerprint", () => {
    const lives: LifeRecord[] = [
      makeLife({ lifeId: "det-0", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.5 }),
      makeLife({ lifeId: "det-1", lifeIndex: 1, outcome: "promoted", fitnessScore: 0.7 }),
      makeLife({ lifeId: "det-2", lifeIndex: 2, outcome: "rejected", fitnessScore: 0.4 })
    ];

    const r1 = lifetimeImprovement(lives);
    const r2 = lifetimeImprovement(lives);

    expect(r1.fingerprint).toBe(r2.fingerprint);
    expect(r1.isRisingCurve).toBe(r2.isRisingCurve);
    expect(r1.regressionAtLives).toEqual(r2.regressionAtLives);
  });

  // CONTROL 21: running average fitness increases correctly across lives
  it("[control-21] competenceCurve running average fitness is correct at each life", () => {
    const lives: LifeRecord[] = [
      makeLife({ lifeId: "avg-0", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.4 }),
      makeLife({ lifeId: "avg-1", lifeIndex: 1, outcome: "promoted", fitnessScore: 0.6 }),
      makeLife({ lifeId: "avg-2", lifeIndex: 2, outcome: "promoted", fitnessScore: 0.8 })
    ];

    const report = lifetimeImprovement(lives);

    expect(report.competenceCurve[0]!.runningAverageFitness).toBeCloseTo(0.4, 6);
    expect(report.competenceCurve[1]!.runningAverageFitness).toBeCloseTo(0.5, 6);
    expect(report.competenceCurve[2]!.runningAverageFitness).toBeCloseTo(0.6, 6);
  });

  // CONTROL 22: regression at the FIRST promoted life does NOT happen (nothing to compare to)
  it("[control-22] first promoted life is never flagged as a regression", () => {
    const lives: LifeRecord[] = [
      makeLife({ lifeId: "first-0", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.1 }) // very low fitness
    ];

    const report = lifetimeImprovement(lives);
    expect(report.regressionAtLives).toHaveLength(0);
    expect(report.competenceCurve[0]!.isRegression).toBe(false);
    expect(report.competenceCurve[0]!.deltaFromPriorPromoted).toBeUndefined();
  });

  it("multiple regressions are all flagged in regressionAtLives", () => {
    const lives: LifeRecord[] = [
      makeLife({ lifeId: "l0", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.9 }),
      makeLife({ lifeId: "l1", lifeIndex: 1, outcome: "promoted", fitnessScore: 0.7 }), // regression
      makeLife({ lifeId: "l2", lifeIndex: 2, outcome: "promoted", fitnessScore: 0.8 }),
      makeLife({ lifeId: "l3", lifeIndex: 3, outcome: "promoted", fitnessScore: 0.6 })  // regression
    ];

    const report = lifetimeImprovement(lives);

    expect(report.isRisingCurve).toBe(false);
    expect(report.regressionAtLives).toHaveLength(2);
    expect(report.regressionAtLives).toContain(1);
    expect(report.regressionAtLives).toContain(3);
  });
});

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

describe("isLifeRecord", () => {
  it("accepts a valid LifeRecord", () => {
    const life = makeLife({ lifeId: "guard-1", lifeIndex: 0, outcome: "promoted", fitnessScore: 0.7 });
    expect(isLifeRecord(life)).toBe(true);
  });

  it("rejects null, non-objects, and incomplete shapes", () => {
    expect(isLifeRecord(null)).toBe(false);
    expect(isLifeRecord(undefined)).toBe(false);
    expect(isLifeRecord({})).toBe(false);
    expect(isLifeRecord({ lifeId: "x" })).toBe(false);
    expect(isLifeRecord({ lifeId: "x", fingerprint: "fp", lifeIndex: 0, completedAt: "t", fitnessScore: 0.5 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// End-to-end samsara arc (full lifecycle across 3 lives)
// ---------------------------------------------------------------------------

describe("full samsara arc (3-life sequence)", () => {
  it("three lives with carry-forward seeding: life 2 is wiser than life 0", () => {
    // Life 0: first iteration — discovers citation-retrieval, archives mistake-A
    const life0 = makeLife({
      lifeId: "samsara-0",
      lifeIndex: 0,
      outcome: "promoted",
      fitnessScore: 0.5,
      karma: makeKarma({
        consolidatedMemory: [makeMemory("citation-retrieval", 0)],
        promotedSkills: [makeSkill("retrieval", 0, 0.5)],
        archivedMistakes: [makeMistake("bad-retrieval-pattern", 0)]
      })
    });

    const c0 = carryForward(life0);

    // Life 1: builds on life 0, adds code-gen, fitness improves
    const seed1: NewLifeSeed = nextLife([life0], [c0], "2026-06-02T00:00:00.000Z");
    expect(seed1.startingMemory).toHaveLength(1); // carries citation-retrieval
    expect(seed1.startingMistakes).toHaveLength(1); // carries bad-retrieval-pattern

    const life1 = makeLife({
      lifeId: "samsara-1",
      lifeIndex: 1,
      outcome: "promoted",
      fitnessScore: 0.75,
      karma: makeKarma({
        consolidatedMemory: [
          makeMemory("citation-retrieval", 1), // supersedes life 0's version
          makeMemory("code-generation", 1)
        ],
        promotedSkills: [makeSkill("code-gen", 1, 0.75)],
        archivedMistakes: [makeMistake("bad-code-pattern", 1)]
      }),
      priorStateFingerprint: c0.fingerprint
    });

    const c1 = carryForward(life1);

    // Life 2: built on life 1, even better
    const seed2: NewLifeSeed = nextLife([life0, life1], [c0, c1], "2026-06-03T00:00:00.000Z");
    expect(seed2.lifeIndex).toBe(2);
    expect(seed2.startingMemory).toHaveLength(2); // citation-retrieval (life 1 version) + code-gen
    expect(seed2.startingMistakes).toHaveLength(2); // both mistakes accumulated
    expect(seed2.rollbackRef).toBe(c1.fingerprint);

    const life2 = makeLife({
      lifeId: "samsara-2",
      lifeIndex: 2,
      outcome: "promoted",
      fitnessScore: 0.9,
      karma: makeKarma({
        consolidatedMemory: [...seed2.startingMemory],
        promotedSkills: [...seed2.startingSkills, makeSkill("synthesis", 2, 0.9)],
        archivedMistakes: [...seed2.startingMistakes]
      }),
      priorStateFingerprint: c1.fingerprint
    });

    // Improvement check across all 3 lives
    const improvement = lifetimeImprovement([life0, life1, life2]);

    expect(improvement.isRisingCurve).toBe(true);
    expect(improvement.regressionAtLives).toHaveLength(0);
    expect(improvement.promotedLives).toBe(3);
    expect(improvement.firstToLastPromotedDelta).toBeCloseTo(0.4, 6); // 0.5 → 0.9
    expect(improvement.overallAverageFitness).toBeCloseTo((0.5 + 0.75 + 0.9) / 3, 6);

    // Life 2 starts wiser: it knows citation-retrieval at life 1 level (better than life 0)
    const latestCitationMemory = seed2.startingMemory.find((m) => m.capability === "citation-retrieval");
    expect(latestCitationMemory).toBeDefined();
    expect(latestCitationMemory!.consolidatedAtLife).toBe(1); // life 1's version (later than life 0)

    // The arc converges toward the optimum
    expect(improvement.summary).toContain("rising");
  });
});
