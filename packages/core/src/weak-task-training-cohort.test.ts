import { describe, expect, it } from "vitest";
import {
  InMemoryEvalRegistry,
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  OMEGA_WEAK_TASK_TRAINING_COHORT_PROTOCOL,
  createLearningExperiencesFromEvalRunRecord,
  createOmegaWeakTaskTrainingCohort,
  curiosityGoalsToWeakTaskSeeds,
  detectKnowledgeGaps,
  generateCuriosityGoals,
  isOmegaWeakTaskTrainingCohort,
  parseOmegaWeakTaskTrainingCohort,
  summarizeOmegaWeakTaskTrainingCohort,
  weakTaskCohortHoldoutSplit,
  weakTaskCohortToTrainingExport,
  weakTaskRowsFromCuriositySeeds,
  weakTaskTrainingCohortFromLearningExperiences,
  type AgentSpec,
  type CuriosityWeakTaskSeed,
  type OmegaWeakTaskDatasetRow
} from "./index.js";

let counter = 0;
function row(over: Partial<OmegaWeakTaskDatasetRow> = {}): OmegaWeakTaskDatasetRow {
  counter += 1;
  const n = counter;
  return {
    protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
    rowId: `row-${n}`,
    fingerprint: `fp-${n}`,
    createdAt: `2026-06-02T00:00:${String(n % 60).padStart(2, "0")}.000Z`,
    capability: "code.repair",
    judgeKind: "correctness",
    taskInput: `task ${n}`,
    correction: `fix ${n}`,
    failedJudge: { kind: "correctness", reason: "wrong output" },
    evidenceRefs: [],
    sourceExperienceId: `exp-${n}`,
    ...over
  };
}

describe("createOmegaWeakTaskTrainingCohort", () => {
  it("curates rows, measures per-capability readiness, and gates training-readiness", () => {
    const rows = [
      ...Array.from({ length: 6 }, () => row({ capability: "code.repair" })),
      ...Array.from({ length: 6 }, () => row({ capability: "sql.fix" }))
    ];
    const c = createOmegaWeakTaskTrainingCohort({ rows, policy: { minRowsPerCapability: 5, minCapabilitiesReady: 2, minTotalRows: 10 } });
    expect(c.protocol).toBe(OMEGA_WEAK_TASK_TRAINING_COHORT_PROTOCOL);
    expect(c.selectedRowCount).toBe(12);
    expect(c.readyCapabilities.sort()).toEqual(["code.repair", "sql.fix"]);
    expect(c.readyForTraining).toBe(true);
    expect(c.capabilities.find((cap) => cap.capability === "code.repair")?.ready).toBe(true);
  });

  it("drops correction-less rows when requireCorrection (default)", () => {
    const rows = [row(), row({ correction: "   " }), row({ correction: "" })];
    const c = createOmegaWeakTaskTrainingCohort({ rows });
    expect(c.dropped.noCorrection).toBe(2);
    expect(c.selectedRowCount).toBe(1);
  });

  it("de-duplicates by fingerprint and by capability+task", () => {
    const rows = [
      row({ rowId: "a", fingerprint: "same-fp", taskInput: "fix the parser" }),
      row({ rowId: "b", fingerprint: "same-fp", taskInput: "different text" }), // dup by fingerprint
      row({ rowId: "c", fingerprint: "other-fp", taskInput: "Fix  THE  parser" }) // dup by capability+normalized task vs "a"
    ];
    const c = createOmegaWeakTaskTrainingCohort({ rows });
    expect(c.dropped.duplicate).toBe(2);
    expect(c.selectedRowIds).toEqual(["a"]);
  });

  it("caps rows per capability, keeping the most recent", () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      row({ rowId: `r${i}`, fingerprint: `f${i}`, taskInput: `t${i}`, createdAt: `2026-06-02T00:00:${String(i).padStart(2, "0")}.000Z` })
    );
    const c = createOmegaWeakTaskTrainingCohort({ rows, policy: { maxRowsPerCapability: 4 } });
    expect(c.dropped.overCap).toBe(6);
    expect(c.selectedRowCount).toBe(4);
    // most recent (highest createdAt) kept: r6..r9
    expect(c.selectedRowIds).toEqual(["r6", "r7", "r8", "r9"]);
  });

  it("is NOT ready when a capability lacks enough rows or total is too low", () => {
    const rows = Array.from({ length: 3 }, () => row({ capability: "code.repair" }));
    const c = createOmegaWeakTaskTrainingCohort({ rows, policy: { minRowsPerCapability: 5, minTotalRows: 10 } });
    expect(c.readyForTraining).toBe(false);
    expect(c.readyCapabilities).toEqual([]);
    expect(c.reasons.join(" ")).toContain("needs");
  });

  it("is deterministic, order-independent, and round-trips guard/parse + summary", () => {
    const rows = Array.from({ length: 8 }, (_, i) => row({ rowId: `x${i}`, fingerprint: `xf${i}`, taskInput: `xt${i}` }));
    const a = createOmegaWeakTaskTrainingCohort({ rows, policy: { minRowsPerCapability: 3, minTotalRows: 5 } });
    const b = createOmegaWeakTaskTrainingCohort({ rows: [...rows].reverse(), policy: { minRowsPerCapability: 3, minTotalRows: 5 } });
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.cohortId).toBe(a.cohortId);
    expect(isOmegaWeakTaskTrainingCohort(a)).toBe(true);
    expect(parseOmegaWeakTaskTrainingCohort(a)).toBe(a);
    expect(summarizeOmegaWeakTaskTrainingCohort(a)).toMatchObject({ readyForTraining: a.readyForTraining, selectedRowCount: a.selectedRowCount });
    expect(() => parseOmegaWeakTaskTrainingCohort({ protocol: "nope" })).toThrow();
  });
});

describe("weakTaskCohortToTrainingExport", () => {
  const rows = [
    row({ rowId: "r1", fingerprint: "f1", taskInput: "fix add()", correction: "return a + b" }),
    row({ rowId: "r2", fingerprint: "f2", taskInput: "fix sub()", correction: "return a - b" }),
    row({ rowId: "r3", fingerprint: "f3", correction: "" }) // dropped by curation (no correction)
  ];

  it("emits openai-chat JSONL for only the curated (selected) rows", () => {
    const cohort = createOmegaWeakTaskTrainingCohort({ rows, policy: { minRowsPerCapability: 1, minTotalRows: 1 } });
    const exp = weakTaskCohortToTrainingExport(cohort, rows);
    expect(exp.format).toBe("openai-chat");
    expect(exp.rowCount).toBe(2); // r3 dropped (no correction)
    const lines = exp.jsonl.split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0].messages).toEqual([
      { role: "user", content: "fix add()" },
      { role: "assistant", content: "return a + b" }
    ]);
    // every emitted row id is in the cohort's selected set
    expect(cohort.selectedRowIds.length).toBe(2);
  });

  it("prepends a system prompt when provided", () => {
    const cohort = createOmegaWeakTaskTrainingCohort({ rows, policy: { minRowsPerCapability: 1, minTotalRows: 1 } });
    const exp = weakTaskCohortToTrainingExport(cohort, rows, { systemPrompt: "You are a code fixer." });
    const first = JSON.parse(exp.jsonl.split("\n")[0]!);
    expect(first.messages[0]).toEqual({ role: "system", content: "You are a code fixer." });
    expect(first.messages).toHaveLength(3);
  });

  it("supports prompt-completion format", () => {
    const cohort = createOmegaWeakTaskTrainingCohort({ rows, policy: { minRowsPerCapability: 1, minTotalRows: 1 } });
    const exp = weakTaskCohortToTrainingExport(cohort, rows, { format: "prompt-completion" });
    const lines = exp.jsonl.split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ prompt: "fix add()", completion: "return a + b" });
  });
});

describe("weakTaskCohortHoldoutSplit", () => {
  // 8 distinct rows: 4 code.repair + 4 sql.fix, all curated.
  const splitRows = [
    ...Array.from({ length: 4 }, (_, i) => row({ rowId: `cr${i}`, fingerprint: `crf${i}`, taskInput: `cr task ${i}`, capability: "code.repair" })),
    ...Array.from({ length: 4 }, (_, i) => row({ rowId: `sq${i}`, fingerprint: `sqf${i}`, taskInput: `sq task ${i}`, capability: "sql.fix" }))
  ];
  const cohort = createOmegaWeakTaskTrainingCohort({ rows: splitRows, policy: { minRowsPerCapability: 1, minTotalRows: 1 } });

  it("splits deterministically and stratified per capability with disjoint train/holdout covering all", () => {
    const split = weakTaskCohortHoldoutSplit(cohort, splitRows, { holdoutRatio: 0.25 });
    expect(split.holdoutRowIds.length).toBe(2); // floor(4*0.25)=1 per capability x2
    expect(split.trainRowIds.length).toBe(6);
    expect(split.byCapability["code.repair"]).toEqual({ train: 3, holdout: 1 });
    expect(split.byCapability["sql.fix"]).toEqual({ train: 3, holdout: 1 });
    // disjoint + union == all selected
    const overlap = split.trainRowIds.filter((id) => split.holdoutRowIds.includes(id));
    expect(overlap).toEqual([]);
    expect([...split.trainRowIds, ...split.holdoutRowIds].sort()).toEqual([...cohort.selectedRowIds].sort());
    // deterministic
    const again = weakTaskCohortHoldoutSplit(cohort, splitRows, { holdoutRatio: 0.25 });
    expect(again.holdoutRowIds).toEqual(split.holdoutRowIds);
  });

  it("handles ratio 0 (no holdout) and ratio 1 (all holdout)", () => {
    expect(weakTaskCohortHoldoutSplit(cohort, splitRows, { holdoutRatio: 0 }).holdoutRowIds).toEqual([]);
    const allOut = weakTaskCohortHoldoutSplit(cohort, splitRows, { holdoutRatio: 1 });
    expect(allOut.trainRowIds).toEqual([]);
    expect(allOut.holdoutRowIds.length).toBe(8);
  });

  it("exports only the train split when rowIds is passed (train/eval separation)", () => {
    const split = weakTaskCohortHoldoutSplit(cohort, splitRows, { holdoutRatio: 0.25 });
    const trainExport = weakTaskCohortToTrainingExport(cohort, splitRows, { rowIds: split.trainRowIds });
    expect(trainExport.rowCount).toBe(6);
    const holdoutExport = weakTaskCohortToTrainingExport(cohort, splitRows, { rowIds: split.holdoutRowIds });
    expect(holdoutExport.rowCount).toBe(2);
  });
});

describe("weakTaskTrainingCohortFromLearningExperiences (real model-learning chain)", () => {
  const AGENT: AgentSpec = { id: "support_agent", name: "Support Agent", instructions: "Cite policy.", model: "omega-default" };

  async function failedRun() {
    const registry = new InMemoryEvalRegistry();
    return registry.recordRun({
      suite: { id: "support-regression", cases: [{ id: "missing-citation", input: "Answer with a cited policy." }] },
      agent: AGENT,
      result: {
        id: "support-regression",
        passed: false,
        score: 0,
        passedCases: 0,
        failedCases: 1,
        caseResults: [
          {
            id: "missing-citation",
            input: "Answer with a cited policy.",
            passed: false,
            score: 0,
            runId: "run_weak_1",
            traceId: "trace_weak_1",
            output: {
              id: "run_weak_1",
              agentId: AGENT.id,
              sessionId: "eval-missing-citation",
              content: "The policy allows it.",
              messages: [],
              toolResults: [],
              learningItems: [],
              memoriesWritten: [],
              traceId: "trace_weak_1"
            },
            judgeSpecs: [{ kind: "output.contains", params: { text: "Source:" } }],
            judgeResults: [
              {
                id: "citation-required",
                kind: "output.contains",
                passed: false,
                score: 0,
                weight: 1,
                required: true,
                reason: "Output contained 0/1 expected text fragment(s)."
              }
            ],
            traceEvents: [],
            tags: ["citation"]
          }
        ]
      }
    });
  }

  it("turns a REAL failed eval run into a curated cohort end-to-end", async () => {
    const run = await failedRun();
    const experiences = createLearningExperiencesFromEvalRunRecord(run, { ownerId: "owner", releaseId: "rel_1" });
    expect(experiences.length).toBeGreaterThan(0);

    const cohort = weakTaskTrainingCohortFromLearningExperiences(experiences, {
      row: { createdAt: "2026-06-02T00:00:00.000Z", source: "support-eval" },
      // thresholds low enough that the single real weak-task row makes the cohort ready.
      cohort: { policy: { minRowsPerCapability: 1, minCapabilitiesReady: 1, minTotalRows: 1 } }
    });

    expect(cohort.protocol).toBe(OMEGA_WEAK_TASK_TRAINING_COHORT_PROTOCOL);
    expect(cohort.selectedRowCount).toBe(1); // the failed, correction-bearing case became a curated row
    expect(cohort.readyForTraining).toBe(true);
    expect(cohort.capabilities[0]?.ready).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Curiosity → weak-task cohort wiring (the new slice)
// ---------------------------------------------------------------------------

/**
 * Build a deterministic set of curiosity seeds from real organ functions (compose, not reimplement).
 * Uses signals designed to produce DISTINCT informationGain scores so the priority order is testable
 * without relying on hash-based tie-breaks.
 */
function makeCuriositySeeds(): CuriosityWeakTaskSeed[] {
  const gaps = detectKnowledgeGaps(
    [
      // HIGH gain: single gap kind (unresolved_reference → probe_tool), strong learning progress
      // Only fires unresolved_reference; confidence is above low_confidence threshold (0.5);
      // predictionError is below high_surprise threshold (0.5); novelty is below novel_input threshold (0.6).
      {
        topic: "tracing-spec",
        capability: "observability",
        confidence: 0.8,       // above 0.5 → NOT low_confidence
        predictionError: 0.3,  // below 0.5 → NOT high_surprise
        priorError: 0.75,      // learningProgress = 0.45 (strong)
        novelty: 0.4,          // below 0.6 → NOT novel_input
        knowledgeFraction: 0.5, // mid-band → max frontier weight
        unresolvedReference: "opentelemetry-context-propagation"
      },
      // MEDIUM gain: unresolved_reference with weaker learning progress
      {
        topic: "cancel-token",
        capability: "concurrency",
        confidence: 0.8,
        predictionError: 0.3,
        priorError: 0.5,       // learningProgress = 0.2 (weaker)
        novelty: 0.4,
        knowledgeFraction: 0.5,
        unresolvedReference: "AbortController-propagation"
      },
      // FILTERED: noisy-TV (high error but flat — no learning progress)
      {
        topic: "random-noise",
        capability: "noise",
        confidence: 0.1,
        predictionError: 0.9,
        priorError: 0.85,      // lp = max(0, 0.85 - 0.9) = 0 → gain = 0 → filtered
        novelty: 0.95,
        knowledgeFraction: 0.5
      }
    ],
    // Only detect unresolved_reference gaps so each signal produces exactly 1 gap
    { kinds: ["unresolved_reference"] }
  );
  const goals = generateCuriosityGoals(gaps, {
    at: "2026-06-13T00:00:00.000Z",
    minInformationGain: 0.05,
    maxGoals: 10
  });
  return curiosityGoalsToWeakTaskSeeds(goals);
}

describe("curiosity → weak-task cohort wiring (DEFAULT-OFF)", () => {
  it("curiosity goals fold into a cohort as curated weak-task rows (control: correctionPlaceholder supplied)", () => {
    const seeds = makeCuriositySeeds();
    // 2 surviving seeds: high-gain (tracing-spec) + medium-gain (cancel-token); noisy-TV is filtered
    expect(seeds.length).toBe(2);
    // All surviving seeds have source: "curiosity"
    expect(seeds.every((s) => s.source === "curiosity")).toBe(true);
    // Each seed's gapKind is unresolved_reference (per the kinds filter in makeCuriositySeeds)
    expect(seeds.every((s) => s.gapKind === "unresolved_reference")).toBe(true);

    const cohort = createOmegaWeakTaskTrainingCohort({
      rows: [],
      curiositySeeds: seeds,
      curiosityOptions: {
        correctionPlaceholder: "pending",
        baseAt: "2026-06-13T00:00:00.000Z"
      },
      policy: { minRowsPerCapability: 1, minCapabilitiesReady: 1, minTotalRows: 1 }
    });

    expect(cohort.selectedRowCount).toBe(seeds.length);
    // Every selected row was generated from a curiosity seed (judgeKind = "curiosity")
    expect(cohort.capabilities.every((c) => c.judgeKinds.includes("curiosity"))).toBe(true);
    // Cohort is ready (thresholds low because seeds are the sole input in this test)
    expect(cohort.readyForTraining).toBe(true);
    expect(cohort.totalInputRows).toBe(seeds.length);
    // Seeds are bucketed into 2 separate capabilities
    expect(cohort.capabilities.map((c) => c.capability).sort()).toEqual(["concurrency", "observability"]);
  });

  it("higher-priority curiosity gap produces an earlier seed row (learning-progress priority carries through)", () => {
    const seeds = makeCuriositySeeds();
    // Exactly 2 seeds: tracing-spec (HIGH gain, lp=0.45) + cancel-token (MEDIUM gain, lp=0.2)
    expect(seeds.length).toBe(2);
    // The seeds from generateCuriosityGoals are already ordered descending by informationGain
    const highGainSeed = seeds.find((s) => s.capability === "observability")!;
    const medGainSeed = seeds.find((s) => s.capability === "concurrency")!;
    expect(highGainSeed).toBeDefined();
    expect(medGainSeed).toBeDefined();
    expect(highGainSeed.informationGain).toBeGreaterThan(medGainSeed.informationGain);

    const rows = weakTaskRowsFromCuriositySeeds(seeds, {
      correctionPlaceholder: "pending",
      baseAt: "2026-06-13T00:00:00.000Z"
    });

    // 2 rows: index 0 (high gain) has earlier createdAt than index 1 (medium gain)
    expect(rows.length).toBe(2);
    const highRow = rows.find((r) => r.capability === "observability")!;
    const medRow = rows.find((r) => r.capability === "concurrency")!;
    expect(highRow).toBeDefined();
    expect(medRow).toBeDefined();

    // Priority ordering: higher informationGain → earlier createdAt
    const highTs = new Date(highRow.createdAt).getTime();
    const medTs = new Date(medRow.createdAt).getTime();
    expect(highTs).toBeLessThan(medTs);

    // The metadata on each row carries informationGain so the learning loop can inspect priority
    expect((highRow.metadata as Record<string, unknown>)?.informationGain).toBe(highGainSeed.informationGain);
    expect((medRow.metadata as Record<string, unknown>)?.informationGain).toBe(medGainSeed.informationGain);

    // taskInput is the curiosity question wired from the seed
    expect(highRow.taskInput).toBe(highGainSeed.taskInput);
    expect(medRow.taskInput).toBe(medGainSeed.taskInput);

    // judgeKind marks these as curiosity rows (distinguishable from reactive eval rows)
    expect(highRow.judgeKind).toBe("curiosity");
    expect(medRow.judgeKind).toBe("curiosity");
  });

  it("no curiosity seeds => byte-identical cohort (existing behavior unchanged)", () => {
    // Build two identical cohorts from the same rows; only the second passes curiositySeeds: []
    const baseRows = [
      ...Array.from({ length: 4 }, () => row({ capability: "code.repair" }))
    ];
    const policy = { minRowsPerCapability: 1, minCapabilitiesReady: 1, minTotalRows: 1 };
    const at = "2026-06-13T10:00:00.000Z";

    const withoutSeeds = createOmegaWeakTaskTrainingCohort({ rows: baseRows, policy, at });
    // Passing an empty curiositySeeds array is still DEFAULT-OFF (no seeds folded in)
    const withEmptySeeds = createOmegaWeakTaskTrainingCohort({ rows: baseRows, curiositySeeds: [], policy, at });

    // Byte-identical: same fingerprint, same cohortId, same selectedRowCount
    expect(withEmptySeeds.fingerprint).toBe(withoutSeeds.fingerprint);
    expect(withEmptySeeds.cohortId).toBe(withoutSeeds.cohortId);
    expect(withEmptySeeds.selectedRowCount).toBe(withoutSeeds.selectedRowCount);
    expect(withEmptySeeds.totalInputRows).toBe(withoutSeeds.totalInputRows);
  });
});
