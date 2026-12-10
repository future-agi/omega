import { describe, expect, it } from "vitest";
import type { OmegaHoldoutResult } from "./adaptation-promotion-gate.js";
import { OMEGA_ADAPTATION_MODE_LADDER } from "./adaptation-selector.js";
import { InMemoryEvalRegistry } from "./eval-registry.js";
import { createLearningExperiencesFromEvalRunRecord } from "./learning.js";
import {
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  weakTaskDatasetRowsFromLearningExperiences,
  type OmegaWeakTaskDatasetRow
} from "./learning-dataset.js";
import { createEchoAdapterTrainer, type OmegaAdapterTrainer } from "./skill-adapter.js";
import { EchoOmegaTrainer, type OmegaTrainer, type OmegaTrainerResult } from "./trainer.js";
import type { AgentSpecAvailableTool, AgentSpecModificationCriteria } from "./agent-self-modification.js";
import type { AgentSpec, TraceEvent } from "./types.js";
import {
  OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
  createOmegaSelfLearningLoopEchoEvaluator,
  isOmegaSelfLearningLoopReceipt,
  omegaSelfLearningLoopEchoEvalMode,
  omegaSelfLearningLoopScoringPath,
  parseOmegaSelfLearningLoopReceipt,
  resolveOmegaSelfLearningLoopEvaluator,
  runOmegaSelfLearningLoop,
  runPostRunAgentSpecSelfImprovement,
  type OmegaSelfLearningLoopEvaluator
} from "./self-learning-loop.js";
import { InMemoryOmegaNegativeLearningStore } from "./negative-learning-store.js";
import {
  OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL,
  type OmegaReplayFixture
} from "./self-learning-replay-gate.js";

const AGENT: AgentSpec = {
  id: "support-agent",
  name: "Support Agent",
  instructions: "Answer policy questions with citations.",
  model: "omega-default"
};

const AT = "2026-06-02T00:00:00.000Z";
const ROW_CREATED_AT = "2026-06-02T00:00:00.000Z";

/**
 * Build a failed eval run with `failedCount` distinct failing cases (each a different input so the
 * cohort de-dup keeps them all) plus one passing case. Goes through the REAL registry + the REAL
 * eval->experience emitter so the test exercises the documented chain, not a synthetic shortcut.
 */
async function failedEvalRun(failedCount: number) {
  const registry = new InMemoryEvalRegistry();
  const failedCases = Array.from({ length: failedCount }, (_, index) => {
    const n = index + 1;
    const id = `missing-citation-${n}`;
    return {
      id,
      input: `Answer policy question ${n} with a cited source.`,
      passed: false,
      score: 0.2,
      runId: `run_weak_${n}`,
      traceId: `trace_weak_${n}`,
      output: {
        id: `run_weak_${n}`,
        agentId: AGENT.id,
        sessionId: `eval-support-regression-${id}`,
        content: `The policy allows it (case ${n}).`,
        messages: [],
        toolResults: [
          { id: `tool_weak_${n}`, name: "policy_search", ok: false, content: null, error: "missing citation index" }
        ],
        learningItems: [],
        memoriesWritten: [],
        traceId: `trace_weak_${n}`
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
      tags: ["citation", "release"]
    };
  });

  const goodCase = {
    id: "good-answer",
    input: "Cite the refund policy.",
    passed: true,
    score: 1,
    runId: "run_good",
    traceId: "trace_good",
    output: {
      id: "run_good",
      agentId: AGENT.id,
      sessionId: "eval-support-regression-good-answer",
      content: "Source: refund policy section 4.",
      messages: [],
      toolResults: [],
      learningItems: [],
      memoriesWritten: [],
      traceId: "trace_good"
    },
    judgeSpecs: [{ kind: "output.contains", params: { text: "Source:" } }],
    judgeResults: [
      {
        id: "citation-required",
        kind: "output.contains",
        passed: true,
        score: 1,
        weight: 1,
        required: true,
        reason: "Output contained 1/1 expected text fragment(s)."
      }
    ],
    traceEvents: [],
    tags: ["citation", "release"]
  };

  const suite = {
    id: "support-regression",
    cases: [...failedCases.map((c) => ({ id: c.id, input: c.input })), { id: goodCase.id, input: goodCase.input }]
  };

  return registry.recordRun({
    suite,
    agent: AGENT,
    result: {
      id: suite.id,
      passed: false,
      score: 0.3,
      passedCases: 1,
      failedCases: failedCount,
      caseResults: [...failedCases, goodCase]
    }
  });
}

async function weakRowsFromFailedRun(failedCount: number): Promise<OmegaWeakTaskDatasetRow[]> {
  const run = await failedEvalRun(failedCount);
  const experiences = createLearningExperiencesFromEvalRunRecord(run, { includePassedCases: true });
  return weakTaskDatasetRowsFromLearningExperiences(experiences, { createdAt: ROW_CREATED_AT });
}

/** Deterministic evaluator factory: returns a pass/fail per row keyed by rowId, by model id. */
function evaluator(
  pass: (rowId: string, modelId: string, isCandidate: boolean) => boolean,
  baseModel: string
): OmegaSelfLearningLoopEvaluator {
  return (rows, modelId) => {
    const isCandidate = modelId !== baseModel;
    const out: Record<string, OmegaHoldoutResult> = {};
    for (const row of rows) {
      const passed = pass(row.rowId, modelId, isCandidate);
      out[row.rowId] = { passed, score: passed ? 1 : 0 };
    }
    return out;
  };
}

function echoRow(rowId: string, echoEval?: string): OmegaWeakTaskDatasetRow {
  return {
    protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
    rowId,
    fingerprint: `${rowId}-fp`,
    createdAt: ROW_CREATED_AT,
    capability: "code.repair",
    judgeKind: "correctness",
    taskInput: `task ${rowId}`,
    correction: `fix ${rowId}`,
    failedJudge: { kind: "correctness", reason: "wrong" },
    evidenceRefs: [`eval:${rowId}`],
    sourceExperienceId: `exp-${rowId}`,
    ...(echoEval !== undefined ? { metadata: { echoEval } } : {})
  };
}

function completedRunTraceEvent(index: number, kind: TraceEvent["kind"], data: Record<string, unknown>): TraceEvent {
  return {
    id: `trace-event-${index}`,
    traceId: "post-run-trace-001",
    runId: "post-run-001",
    kind,
    timestamp: AT,
    data
  };
}

describe("omega self-learning loop", () => {
  it("shares the deterministic echo evaluator used by CLI and server dry-run learning loops", async () => {
    const baseModel = "omega-base/v0";
    const rows = [
      echoRow("fixed"),
      echoRow("unfixed", "unfixed"),
      echoRow("stable-pass", "stable-pass"),
      echoRow("regress", "regress"),
      echoRow("unknown", "not-a-mode")
    ];
    const evaluate = createOmegaSelfLearningLoopEchoEvaluator(baseModel);

    expect(omegaSelfLearningLoopEchoEvalMode(rows[0]!)).toBe("fixed");
    expect(omegaSelfLearningLoopEchoEvalMode(rows[4]!)).toBe("fixed");
    expect(await evaluate(rows, baseModel)).toEqual({
      fixed: { passed: false },
      unfixed: { passed: false },
      "stable-pass": { passed: true },
      regress: { passed: true },
      unknown: { passed: false }
    });
    expect(await evaluate(rows, "omega-candidate/v0")).toEqual({
      fixed: { passed: true },
      unfixed: { passed: false },
      "stable-pass": { passed: true },
      regress: { passed: false },
      unknown: { passed: true }
    });
  });

  it("runs detect->cohort->split->train->held-out eval->promotion-gate end to end and PROMOTES on a real improvement", async () => {
    const rows = await weakRowsFromFailedRun(8);
    expect(rows).toHaveLength(8);

    const baseModel = "omega-default";
    // Candidate fixes every held-out task; baseline fails them all -> all improved, no regressions.
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);

    const receipt = await runOmegaSelfLearningLoop({
      experiences: undefined,
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });

    expect(receipt.protocol).toBe(OMEGA_SELF_LEARNING_LOOP_PROTOCOL);
    expect(isOmegaSelfLearningLoopReceipt(receipt)).toBe(true);
    expect(parseOmegaSelfLearningLoopReceipt(receipt)).toBe(receipt);

    expect(receipt.stage).toBe("gated");
    expect(receipt.outcome).toBe("promoted");
    expect(receipt.decision).toBe("promote");
    expect(receipt.readiness.readyForTraining).toBe(true);

    // Trainer + candidate are real, threaded through the loop.
    const trainerResult = receipt.trainerResult as OmegaTrainerResult;
    expect(trainerResult.protocol).toBe("omega-trainer/v0");
    expect(receipt.candidateModelId).toBe(trainerResult.candidateModelId);
    expect(receipt.candidateModelId).toMatch(/^omega-default:omega-echo-/);

    // Held-out split is non-empty and disjoint from train; gate compared the holdout.
    expect(receipt.provenance.holdoutRowIds.length).toBe(2);
    expect(receipt.provenance.trainRowIds.length).toBe(6);
    const overlap = receipt.provenance.holdoutRowIds.filter((id) => receipt.provenance.trainRowIds.includes(id));
    expect(overlap).toHaveLength(0);
    expect(receipt.gate?.comparedTasks).toBe(2);
    expect(receipt.gate?.improved).toHaveLength(2);
    expect(receipt.gate?.regressed).toHaveLength(0);

    // Lineage + rollback refs.
    expect(receipt.provenance.cohortFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.provenance.gateFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.provenance.rollbackModelId).toBe(baseModel);
    expect(receipt.provenance.sourceExperienceIds.length).toBeGreaterThan(0);
    expect(receipt.provenance.evidenceRefs.some((ref) => ref.startsWith("eval:"))).toBe(true);
    expect(receipt.summary).toContain("Promoted");

    // Deterministic given deterministic deps: a second identical run yields the same fingerprint.
    const receipt2 = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });
    expect(receipt2.fingerprint).toBe(receipt.fingerprint);
    expect(receipt2.loopId).toBe(receipt.loopId);
  });

  it("says a candidate the trainer marks supplied was not trained by the loop; a trainer that trains keeps 'trained candidate'", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    const run = (trainer: OmegaTrainer) => runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer, evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });
    // A candidate trained outside the loop (as `omega learn loop` hands it over): the loop trains nothing.
    const supplied: OmegaTrainer = {
      trainerId: "test-supplied/v0",
      async train(input) {
        return { protocol: "omega-trainer/v0", trainerId: "test-supplied/v0", candidateModelId: "acme:ft-1", baseModel: input.baseModel, at: AT, metadata: { status: "supplied" } };
      }
    };
    const receipt = await run(supplied);
    expect(receipt.reasons[0]).toBe("curated 8 rows; candidate acme:ft-1 was supplied, not trained by the loop (train split: 6 rows)");
    expect(receipt.reasons.join("\n")).not.toContain("trained candidate");

    const echo = await run(new EchoOmegaTrainer({ at: AT }));
    expect(echo.reasons[0]).toBe(`curated 8 rows; trained candidate ${echo.candidateModelId} on 6 rows`);
  });

  it("REJECTS a candidate that regresses a held-out task (anti-forgetting)", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // Baseline passes BOTH held-out tasks; candidate flips one to failing -> 1 regression -> reject
    // (strict anti-forgetting: maxRegressions defaults to 0).
    const holdoutIds = [...rows.map((r) => r.rowId)].sort().slice(-2);
    const regressedId = holdoutIds[holdoutIds.length - 1];
    const evaluate = evaluator((rowId, _modelId, isCandidate) => {
      if (!isCandidate) return true; // baseline passes everything
      return rowId !== regressedId; // candidate breaks the last holdout row
    }, baseModel);

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });

    expect(receipt.stage).toBe("gated");
    expect(receipt.outcome).toBe("rejected");
    expect(receipt.decision).toBe("reject");
    expect(receipt.gate?.regressed).toContain(regressedId);
    expect(receipt.gate?.netImprovement).toBeLessThan(1);
    // Rollback ref preserved: we kept the base model.
    expect(receipt.provenance.rollbackModelId).toBe(baseModel);
    expect(receipt.candidateModelId).toBeDefined();
    expect(receipt.summary).toContain("Rejected");
  });

  it("records a REJECTED candidate to negative-learning memory and SKIPS re-training it next time (loop step 8)", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";
    const holdoutIds = [...rows.map((r) => r.rowId)].sort().slice(-2);
    const regressedId = holdoutIds[holdoutIds.length - 1];
    const evaluate = evaluator((rowId, _modelId, isCandidate) => (isCandidate ? rowId !== regressedId : true), baseModel);
    const negativeLearningStore = new InMemoryOmegaNegativeLearningStore();
    const input = {
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      negativeLearningStore
    };

    // First run: the candidate regresses -> gate rejects -> the loop archives it.
    const first = await runOmegaSelfLearningLoop(input);
    expect(first.outcome).toBe("rejected");
    const archived = await negativeLearningStore.list();
    expect(archived.length).toBe(1);
    expect(archived[0].cohortFingerprint).toBe(first.provenance.cohortFingerprint);

    // Second run with the SAME evidence + base model: skipped before any training (no candidate).
    const second = await runOmegaSelfLearningLoop(input);
    expect(second.outcome).toBe("skipped-known-bad");
    expect(second.stage).toBe("skipped");
    expect(second.candidateModelId).toBeUndefined();
    // Still append-only: the skip did not record a second rejection.
    expect((await negativeLearningStore.list()).length).toBe(1);
  });

  it("does NOT archive a PROMOTE, and an absent store leaves behavior unchanged", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel); // promote
    const negativeLearningStore = new InMemoryOmegaNegativeLearningStore();
    const promoted = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      negativeLearningStore
    });
    expect(promoted.outcome).toBe("promoted");
    expect((await negativeLearningStore.list()).length).toBe(0); // promotes are not known-bad

    // No store -> unchanged (no skip path); a re-run of the promote case still promotes.
    const noStore = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });
    expect(noStore.outcome).toBe("promoted");
  });

  it("stops EARLY with a governed not-ready receipt when the cohort is below threshold (no training, no eval)", async () => {
    const rows = await weakRowsFromFailedRun(1); // a single weak row cannot meet the readiness gate
    const baseModel = "omega-default";

    let evaluatorCalls = 0;
    let trainerCalls = 0;
    const evaluate: OmegaSelfLearningLoopEvaluator = (evalRows) => {
      evaluatorCalls += 1;
      return Object.fromEntries(evalRows.map((row) => [row.rowId, { passed: true } as OmegaHoldoutResult]));
    };
    const trainer = {
      trainerId: "spy-trainer",
      async train() {
        trainerCalls += 1;
        throw new Error("trainer must not be called when the cohort is not ready");
      }
    };

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer, evaluate },
      // Default readiness thresholds (10 total rows / 5 per capability) are not met by 1 row.
      at: AT
    });

    expect(receipt.stage).toBe("not-ready");
    expect(receipt.outcome).toBe("not-ready");
    expect(receipt.decision).toBeUndefined();
    expect(receipt.readiness.readyForTraining).toBe(false);
    expect(receipt.candidateModelId).toBeUndefined();
    expect(receipt.trainerResult).toBeUndefined();
    expect(receipt.gate).toBeUndefined();
    expect(receipt.provenance.trainRowIds).toHaveLength(0);
    expect(receipt.provenance.holdoutRowIds).toHaveLength(0);
    expect(receipt.provenance.rollbackModelId).toBe(baseModel);
    // No model side effects on an early abort.
    expect(trainerCalls).toBe(0);
    expect(evaluatorCalls).toBe(0);
    expect(receipt.summary).toContain("Not ready");
  });

  it("accepts raw learning experiences and maps them into the cohort itself", async () => {
    const run = await failedEvalRun(8);
    const experiences = createLearningExperiencesFromEvalRunRecord(run, { includePassedCases: true });
    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);

    const receipt = await runOmegaSelfLearningLoop({
      experiences,
      rowOptions: { createdAt: ROW_CREATED_AT },
      baseModel,
      deps: { evaluate }, // default EchoOmegaTrainer
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });

    expect(receipt.outcome).toBe("promoted");
    expect(receipt.readiness.selectedRowCount).toBe(8);
    expect(receipt.candidateModelId).toBeDefined();
  });

  it("aborts (governed) with an empty-holdout receipt when the holdout ratio rounds down to zero", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";
    let trainerCalls = 0;
    const trainer = {
      trainerId: "spy-trainer",
      async train(): Promise<OmegaTrainerResult> {
        trainerCalls += 1;
        throw new Error("trainer must not be called with an empty holdout");
      }
    };
    const evaluate: OmegaSelfLearningLoopEvaluator = () => ({});

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer, evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.05, // floor(8 * 0.05) = 0 holdout rows
      at: AT
    });

    expect(receipt.stage).toBe("empty-holdout");
    expect(receipt.outcome).toBe("empty-holdout");
    expect(receipt.decision).toBeUndefined();
    expect(receipt.candidateModelId).toBeUndefined();
    expect(trainerCalls).toBe(0);
  });

  // ──── Phase 4B: adaptation-mode SELECT wired into the loop ────────────────────────────────────

  it("4B: records selectedAdaptationMode + justification on every post-readiness receipt (default path is byte-identical)", async () => {
    // The selector runs in the default (non-dispatch) path; the trainer still runs as before.
    const rows = await weakRowsFromFailedRun(8); // output.contains judge kind -> isKnowledgeGap
    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    let trainerCalled = false;
    const spyTrainer = {
      trainerId: "spy",
      async train(trainInput: Parameters<EchoOmegaTrainer["train"]>[0]): Promise<OmegaTrainerResult> {
        trainerCalled = true;
        return new EchoOmegaTrainer({ at: AT }).train(trainInput);
      }
    };

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: spyTrainer, evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
      // dispatchByAdaptationMode is NOT set -> default path, trainer always runs
    });

    // Default path: trainer fires as before (byte-identical).
    expect(trainerCalled).toBe(true);
    expect(receipt.outcome).toBe("promoted");

    // Selection is recorded on the receipt as governed lineage.
    expect(receipt.selectedAdaptationMode).toBeDefined();
    expect(OMEGA_ADAPTATION_MODE_LADDER).toContain(receipt.selectedAdaptationMode);
    expect(receipt.adaptationModeJustification).toBeDefined();
    expect(typeof receipt.adaptationModeJustification).toBe("string");
    expect((receipt.adaptationModeJustification ?? "").length).toBeGreaterThan(0);

    // These rows use `output.contains` judge kind -> knowledge-gap signal -> cheapest rung.
    expect(receipt.selectedAdaptationMode).toBe("memory/prompt/policy");
  });

  it("4B: missing-knowledge cohort (output.contains judge) SELECTS cheapest rung; with dispatchByAdaptationMode=true NO trainer call fires", async () => {
    // output.contains judge kind triggers isKnowledgeGap -> memory/prompt/policy (rank 0, lightweight).
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    let trainerCalled = false;
    const spyTrainer = {
      trainerId: "spy",
      async train(): Promise<OmegaTrainerResult> {
        trainerCalled = true;
        throw new Error("trainer MUST NOT be called for a lightweight-mode selection");
      }
    };

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: spyTrainer, evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      dispatchByAdaptationMode: true // opt-in dispatch gate
    });

    // The selector chose the cheapest reversible rung (rank 0).
    expect(receipt.selectedAdaptationMode).toBe("memory/prompt/policy");
    expect(OMEGA_ADAPTATION_MODE_LADDER.indexOf("memory/prompt/policy")).toBe(0);

    // Governed early-return: no trainer call, no candidate produced.
    expect(trainerCalled).toBe(false);
    expect(receipt.outcome).toBe("lightweight-mode-selected");
    expect(receipt.stage).toBe("mode-selected-lightweight");
    expect(receipt.candidateModelId).toBeUndefined();
    expect(receipt.trainerResult).toBeUndefined();
    expect(receipt.gate).toBeUndefined();
    expect(receipt.decision).toBeUndefined();

    // Receipt is fully structured (not a throw) + carries justification.
    expect(receipt.protocol).toBe(OMEGA_SELF_LEARNING_LOOP_PROTOCOL);
    expect(isOmegaSelfLearningLoopReceipt(receipt)).toBe(true);
    expect(receipt.adaptationModeJustification).toBeDefined();
    expect(receipt.reasons.some((r) => r.includes("cheapest-reversible") || r.includes("lightweight"))).toBe(true);
    expect(receipt.summary).toContain("Lightweight mode selected");
    expect(receipt.provenance.rollbackModelId).toBe(baseModel);
  });

  it("4B: deep-regression cohort (correctness judge, high evidenceVolume) SELECTS heavier rung; with dispatchByAdaptationMode=true trainer IS called", async () => {
    // correctness judge kind is in reasoningJudges -> isReasoningPattern (when no knowledgeGap).
    // With 50 rows selected, evidenceVolume=50 >= bakeEvidenceThreshold(40, medium risk) -> adapter/sparse (rank 3).
    const correctnessRows: OmegaWeakTaskDatasetRow[] = Array.from({ length: 50 }, (_, i) => ({
      protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
      rowId: `reasoning-${i + 1}`,
      fingerprint: `reasoning-${i + 1}-fp`,
      createdAt: ROW_CREATED_AT,
      capability: "reasoning.multi-step",
      // "correctness" is a reasoningJudge kind -> isReasoningPattern, not a knowledgeGap
      judgeKind: "correctness",
      taskInput: `Solve multi-step reasoning problem ${i + 1}`,
      correction: `Step-by-step solution for problem ${i + 1}`,
      failedJudge: { kind: "correctness", reason: "incorrect reasoning chain" },
      evidenceRefs: [`eval:reasoning-${i + 1}`],
      sourceExperienceId: `exp-reasoning-${i + 1}`
    }));

    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    let trainerCalled = false;
    const spyTrainer = {
      trainerId: "spy",
      async train(trainInput: Parameters<EchoOmegaTrainer["train"]>[0]): Promise<OmegaTrainerResult> {
        trainerCalled = true;
        return new EchoOmegaTrainer({ at: AT }).train(trainInput);
      }
    };

    const receipt = await runOmegaSelfLearningLoop({
      rows: correctnessRows,
      baseModel,
      deps: { trainer: spyTrainer, evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 10 },
      holdoutRatio: 0.2,
      at: AT,
      dispatchByAdaptationMode: true
    });

    // With 50 correctness-judged rows, evidenceVolume=50 > 40 -> adapter/sparse (rank 3, heavy).
    expect(receipt.selectedAdaptationMode).toBe("adapter/sparse");
    expect(OMEGA_ADAPTATION_MODE_LADDER.indexOf("adapter/sparse")).toBe(3);
    // rank 3 > LIGHTWEIGHT_MODE_MAX_RANK(2) -> dispatch proceeds to trainer.
    expect(trainerCalled).toBe(true);
    // The heavy-rung path goes through the full train→eval→gate pipeline.
    expect(["promoted", "rejected"]).toContain(receipt.outcome);
    expect(receipt.stage).toBe("gated");
    expect(receipt.candidateModelId).toBeDefined();
    expect(receipt.gate).toBeDefined();

    // Governed lineage is recorded.
    expect(receipt.adaptationModeJustification).toBeDefined();
    expect((receipt.adaptationModeJustification ?? "").length).toBeGreaterThan(0);
  });

  it("4B: existing promote/reject/negative-learning behaviors are UNCHANGED by the selector integration", async () => {
    // Verifies that adding the selector does not change the default promote path or the reject path.
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // --- promote (default, no dispatchByAdaptationMode) ---
    const promoteEval = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    const promoted = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: promoteEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });
    expect(promoted.outcome).toBe("promoted");
    expect(promoted.stage).toBe("gated");
    expect(promoted.decision).toBe("promote");

    // --- reject (regression, default, no dispatchByAdaptationMode) ---
    const holdoutIds = [...rows.map((r) => r.rowId)].sort().slice(-2);
    const regressedId = holdoutIds[holdoutIds.length - 1];
    const rejectEval = evaluator((rowId, _modelId, isCandidate) => (isCandidate ? rowId !== regressedId : true), baseModel);
    const rejected = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: rejectEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });
    expect(rejected.outcome).toBe("rejected");
    expect(rejected.gate?.regressed).toContain(regressedId);

    // --- negative-learning skip is still intact ---
    const negativeLearningStore = new InMemoryOmegaNegativeLearningStore();
    const rejectInput = {
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: rejectEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      negativeLearningStore
    };
    const firstRun = await runOmegaSelfLearningLoop(rejectInput);
    expect(firstRun.outcome).toBe("rejected");
    const secondRun = await runOmegaSelfLearningLoop(rejectInput);
    expect(secondRun.outcome).toBe("skipped-known-bad");
    expect(secondRun.candidateModelId).toBeUndefined();
  });

  it("wires post-run trace into selfImproveAgentSpec: failure signals compute a different AgentSpec and a clean trace stays byte-identical", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    const currentSpec: AgentSpec = {
      ...AGENT,
      tools: ["policy_search"],
      reliabilityPolicy: { default: "forgiving" }
    };

    const failureTrace: TraceEvent[] = [
      completedRunTraceEvent(1, "model.requested", {}),
      completedRunTraceEvent(2, "tool.started", { name: "policy_search" }),
      completedRunTraceEvent(3, "tool.finished", { name: "policy_search", ok: false, error: "timeout" }),
      completedRunTraceEvent(4, "tool.started", { name: "policy_search" }),
      completedRunTraceEvent(5, "tool.finished", { name: "policy_search", ok: false, error: "timeout" })
    ];

    const failed = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      agentSpecSelfImprovement: {
        currentSpec,
        traceEvents: failureTrace,
        criteria: { failFastThreshold: 2 }
      }
    });

    expect(failed.outcome).toBe("promoted");
    expect(failed.agentSpecSelfImprovement).toBeDefined();
    expect(failed.agentSpecSelfImprovement?.signals.toolFailures?.["policy_search"]).toBe(2);
    expect(failed.agentSpecSelfImprovement?.outcome.proposal.changes.map((change) => change.kind)).toContain(
      "tighten_reliability"
    );
    expect(failed.agentSpecSelfImprovement?.outcome.applied?.decision).toBe("promote");
    expect(failed.agentSpecSelfImprovement?.outcome.applied?.rollback.priorSpec).toEqual(currentSpec);
    expect(failed.improvedAgentSpec).toBeDefined();
    expect(JSON.stringify(failed.improvedAgentSpec)).not.toBe(JSON.stringify(currentSpec));
    expect(failed.improvedAgentSpec?.reliabilityPolicy?.perTool?.["policy_search"]).toBe("fail_fast");

    const cleanTrace: TraceEvent[] = [
      completedRunTraceEvent(1, "model.requested", {}),
      completedRunTraceEvent(2, "tool.started", { name: "policy_search" }),
      completedRunTraceEvent(3, "tool.finished", { name: "policy_search", ok: true })
    ];

    const clean = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      agentSpecSelfImprovement: {
        currentSpec,
        traceEvents: cleanTrace,
        criteria: { failFastThreshold: 2 }
      }
    });

    expect(clean.outcome).toBe("promoted");
    expect(clean.agentSpecSelfImprovement).toBeDefined();
    expect(clean.agentSpecSelfImprovement?.signals.toolFailures).toBeUndefined();
    expect(clean.agentSpecSelfImprovement?.outcome.proposal.changes).toHaveLength(0);
    expect(clean.agentSpecSelfImprovement?.outcome.applied).toBeUndefined();
    expect(clean.improvedAgentSpec).toBeUndefined();
    expect(JSON.stringify(clean.improvedAgentSpec ?? currentSpec)).toBe(JSON.stringify(currentSpec));
  });
});

// ──── Phase: delayed-replay gate wired into self-learning loop ────────────────────────────────

/**
 * Minimal replay fixture factory: a single earlier-promoted competency fixture.
 */
function makeReplayFixture(
  fixtureId: string,
  capability = "tool-calling",
  sourceLoopId = "loop-0"
): OmegaReplayFixture {
  return {
    fixtureId,
    capability,
    label: `earlier competency task ${fixtureId}`,
    kind: "holdout-row",
    sourceLoopId
  };
}

describe("omega self-learning loop — delayed-replay gate integration", () => {
  // ── falsifiable control 1: candidate fixes the current cohort but REGRESSES an
  //    earlier promoted competency → the loop now REJECTS (would have promoted on the
  //    immediate gate alone) ────────────────────────────────────────────────────────
  it("REJECTS via replay gate when candidate fixes current cohort but regresses an earlier competency (would have promoted on immediate gate alone)", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // Immediate gate: candidate improves all held-out rows (baseline fails, candidate passes).
    const immediateEvaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);

    // Replay gate: earlier "tool-calling" competency is regressed (all fixtures fail).
    const replayFixtures: OmegaReplayFixture[] = [
      makeReplayFixture("earlier-tool-1", "tool-calling", "loop-0"),
      makeReplayFixture("earlier-tool-2", "tool-calling", "loop-0")
    ];
    const replayEvaluate = () => ({ passed: false, score: 0 }); // always fails → regression

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: immediateEvaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      replaySet: replayFixtures,
      replayEvaluate
    });

    // Outcome: REJECTED by the replay gate (not by the immediate gate).
    expect(receipt.outcome).toBe("rejected");
    expect(receipt.stage).toBe("gated");

    // The immediate gate itself said "promote" — confirm via gate summary.
    expect(receipt.gate?.decision).toBe("promote");

    // The replay gate caught the earlier-competency regression.
    expect(receipt.replayGate).toBeDefined();
    expect(receipt.replayGate?.protocol).toBe(OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL);
    expect(receipt.replayGate?.decision).toBe("reject");
    expect(receipt.replayGate?.regressedCapabilities).toContain("tool-calling");
    expect(receipt.replayGate?.immediateGateOnly).toBe(false);
    expect(receipt.replayGate?.replayFixtureCount).toBe(2);

    // Receipt lineage: replay gate reasons and summary surfaces the override.
    expect(receipt.reasons.some((r) => r.includes("replay-gate decision: reject"))).toBe(true);
    expect(receipt.summary).toContain("replay gate");
    expect(receipt.summary).toContain("tool-calling");

    // Candidate was produced (training ran before the gate) but the decision is reject.
    expect(receipt.candidateModelId).toBeDefined();
    expect(receipt.provenance.rollbackModelId).toBe(baseModel);
  });

  // ── falsifiable control 2: candidate fixes the current cohort AND no earlier
  //    competency regresses → promotes as expected ─────────────────────────────────
  it("PROMOTES when the candidate fixes the current cohort and all earlier competencies pass the replay gate", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // Immediate gate: candidate improves all held-out rows.
    const immediateEvaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);

    // Replay gate: all earlier fixtures pass (no regression).
    const replayFixtures: OmegaReplayFixture[] = [
      makeReplayFixture("earlier-math-1", "math-reasoning", "loop-0"),
      makeReplayFixture("earlier-code-1", "code-generation", "loop-1")
    ];
    const replayEvaluate = () => ({ passed: true, score: 1 }); // all pass → no regression

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: immediateEvaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      replaySet: replayFixtures,
      replayEvaluate
    });

    // Outcome: PROMOTED — both gates passed.
    expect(receipt.outcome).toBe("promoted");
    expect(receipt.stage).toBe("gated");
    expect(receipt.gate?.decision).toBe("promote");

    // Replay gate ran and also promoted.
    expect(receipt.replayGate).toBeDefined();
    expect(receipt.replayGate?.decision).toBe("promote");
    expect(receipt.replayGate?.regressedCapabilities).toEqual([]);
    expect(receipt.replayGate?.passedCapabilities.sort()).toEqual(
      ["code-generation", "math-reasoning"].sort()
    );

    // Summary reflects a normal promotion (not a replay-gate override).
    expect(receipt.summary).toContain("Promoted");
    expect(receipt.candidateModelId).toBeDefined();
  });

  // ── falsifiable control 3: no replaySet supplied → byte-identical to today ───────
  it("is byte-identical when no replaySet is supplied — existing promote/reject behaviors unchanged", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // Promote path: no replaySet -> replayGate absent on receipt.
    const promoteEval = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    const promoted = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: promoteEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
      // No replaySet, no replayEvaluate
    });
    expect(promoted.outcome).toBe("promoted");
    expect(promoted.replayGate).toBeUndefined();

    // Reject path: same — replayGate absent, immediate-gate rejection unchanged.
    const holdoutIds = [...rows.map((r) => r.rowId)].sort().slice(-2);
    const regressedId = holdoutIds[holdoutIds.length - 1];
    const rejectEval = evaluator(
      (rowId, _modelId, isCandidate) => (isCandidate ? rowId !== regressedId : true),
      baseModel
    );
    const rejected = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: rejectEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
      // No replaySet, no replayEvaluate
    });
    expect(rejected.outcome).toBe("rejected");
    expect(rejected.gate?.regressed).toContain(regressedId);
    expect(rejected.replayGate).toBeUndefined();

    // Fingerprint is stable: two identical no-replay-set runs produce the same fingerprint.
    const promoted2 = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: promoteEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });
    expect(promoted2.fingerprint).toBe(promoted.fingerprint);
  });

  // ── bonus: replay gate is NOT run when the immediate gate already REJECTS ──────────
  //    (no wasted replay evaluation on already-doomed candidates)
  // (test preserved verbatim below — do not remove)
  it("skips the replay gate when the immediate gate already REJECTS (no wasted replay evaluation)", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // Immediate gate: candidate regresses a holdout row → immediate reject.
    const holdoutIds = [...rows.map((r) => r.rowId)].sort().slice(-2);
    const regressedId = holdoutIds[holdoutIds.length - 1];
    const immediateEvaluate = evaluator(
      (rowId, _modelId, isCandidate) => (isCandidate ? rowId !== regressedId : true),
      baseModel
    );

    let replayEvaluatorCalled = false;
    const replayFixtures: OmegaReplayFixture[] = [
      makeReplayFixture("earlier-cap-1", "summarization", "loop-0")
    ];
    const replayEvaluate = () => {
      replayEvaluatorCalled = true;
      return { passed: true, score: 1 };
    };

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: immediateEvaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      replaySet: replayFixtures,
      replayEvaluate
    });

    // Immediate gate rejected → replay gate was not called.
    expect(receipt.gate?.decision).toBe("reject");
    expect(receipt.outcome).toBe("rejected");
    expect(receipt.replayGate).toBeUndefined();
    expect(replayEvaluatorCalled).toBe(false);
  });
});

// ──── Phase: skill-adapter consumer wired into the self-learning loop (weight-rung path) ───────
//
// Falsifiable controls:
//   1. dispatchByAdaptationMode=true + WEIGHT rung (adapter/sparse) → receipt carries skillAdapter
//      (skillName, target modules, status, rollbackRef) built by the echo trainer (no spend).
//   2. CHEAP-rung cohort (lightweight early return) → NO adapter built (no skillAdapter on receipt).
//   3. Default path (dispatchByAdaptationMode absent/false) → byte-identical, no adapter, existing
//      tests unchanged.
//   4. Adapter is promoted ONLY when the loop's existing held-out gate passed (governed, not auto):
//      gate-reject → adapter status = "trained" (not "promoted").

describe("omega self-learning loop — skill-adapter consumer (weight-rung path)", () => {
  // ── falsifiable control 1: weight-rung cohort builds a governed skill adapter ───
  it("WEIGHT-rung cohort (adapter/sparse, dispatchByAdaptationMode=true) builds a governed skill adapter on the receipt using the echo trainer (no spend)", async () => {
    // 50 correctness-judged rows -> isReasoningPattern + evidenceVolume=50 >= 40 -> adapter/sparse (rank 3)
    const weightRows: OmegaWeakTaskDatasetRow[] = Array.from({ length: 50 }, (_, i) => ({
      protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
      rowId: `skill-weight-${i + 1}`,
      fingerprint: `skill-weight-${i + 1}-fp`,
      createdAt: "2026-06-02T00:00:00.000Z",
      capability: "reasoning.multi-step",
      judgeKind: "correctness",
      taskInput: `Problem ${i + 1}`,
      correction: `Solution ${i + 1}`,
      failedJudge: { kind: "correctness", reason: "wrong" },
      evidenceRefs: [`eval:skill-weight-${i + 1}`],
      sourceExperienceId: `exp-skill-weight-${i + 1}`
    }));

    const baseModel = "omega-default";
    // All held-out rows improve (baseline fails, candidate passes) -> gate promotes.
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);

    let adapterTrainerCalled = false;
    const spyAdapterTrainer: OmegaAdapterTrainer = {
      async train(spec, dataset) {
        adapterTrainerCalled = true;
        // Delegate to the real echo adapter trainer so the weightsRef is deterministic.
        return createEchoAdapterTrainer().train(spec, dataset);
      }
    };

    const receipt = await runOmegaSelfLearningLoop({
      rows: weightRows,
      baseModel,
      deps: {
        trainer: new EchoOmegaTrainer({ at: "2026-06-02T00:00:00.000Z" }),
        evaluate,
        adapterTrainer: spyAdapterTrainer
      },
      policy: { minRowsPerCapability: 2, minTotalRows: 10 },
      holdoutRatio: 0.2,
      at: "2026-06-02T00:00:00.000Z",
      dispatchByAdaptationMode: true
    });

    // Selector chose adapter/sparse (rank 3 > LIGHTWEIGHT_MODE_MAX_RANK=2).
    expect(receipt.selectedAdaptationMode).toBe("adapter/sparse");

    // The loop went through the full train→eval→gate path.
    expect(["promoted", "rejected"]).toContain(receipt.outcome);
    expect(receipt.stage).toBe("gated");
    expect(receipt.candidateModelId).toBeDefined();

    // The adapter trainer was called (the injected spy).
    expect(adapterTrainerCalled).toBe(true);

    // The receipt carries governed skill-adapter lineage.
    expect(receipt.skillAdapter).toBeDefined();
    const sa = receipt.skillAdapter!;
    // skillName = dominant capability from the cohort.
    expect(sa.skillName).toBe("reasoning.multi-step");
    // target modules must be present (the default LoRA target).
    expect(Array.isArray(sa.target.targetModules)).toBe(true);
    expect(sa.target.targetModules.length).toBeGreaterThan(0);
    expect(sa.target.method).toBeDefined();
    // weightsRef is present (echo trainer produces a content-derived ref).
    expect(typeof sa.weightsRef).toBe("string");
    expect((sa.weightsRef ?? "").length).toBeGreaterThan(0);
    // rollbackRef points back to the base model.
    expect(typeof sa.rollbackRef).toBe("string");
    expect(sa.rollbackRef).toContain(baseModel);
    // status is determined by the gate (this evaluate promotes, so adapter is promoted).
    expect(sa.status).toBe("promoted");
    // echoTrainer=false because we injected a real spy trainer (not the default echo).
    expect(sa.echoTrainer).toBe(false);
  });

  // ── falsifiable control 1b: default echo trainer is used when adapterTrainer is absent ─────
  it("uses the echo adapter trainer (no spend) by default when adapterTrainer dep is absent", async () => {
    const weightRows: OmegaWeakTaskDatasetRow[] = Array.from({ length: 50 }, (_, i) => ({
      protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
      rowId: `echo-default-${i + 1}`,
      fingerprint: `echo-default-${i + 1}-fp`,
      createdAt: "2026-06-02T00:00:00.000Z",
      capability: "reasoning.multi-step",
      judgeKind: "correctness",
      taskInput: `Problem ${i + 1}`,
      correction: `Solution ${i + 1}`,
      failedJudge: { kind: "correctness", reason: "wrong" },
      evidenceRefs: [`eval:echo-default-${i + 1}`],
      sourceExperienceId: `exp-echo-default-${i + 1}`
    }));

    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);

    const receipt = await runOmegaSelfLearningLoop({
      rows: weightRows,
      baseModel,
      deps: {
        trainer: new EchoOmegaTrainer({ at: "2026-06-02T00:00:00.000Z" }),
        evaluate
        // adapterTrainer is intentionally absent -> default echo
      },
      policy: { minRowsPerCapability: 2, minTotalRows: 10 },
      holdoutRatio: 0.2,
      at: "2026-06-02T00:00:00.000Z",
      dispatchByAdaptationMode: true
    });

    expect(receipt.selectedAdaptationMode).toBe("adapter/sparse");
    expect(receipt.skillAdapter).toBeDefined();
    const sa = receipt.skillAdapter!;
    // echoTrainer=true: the loop used the default echo adapter trainer (no real weights).
    expect(sa.echoTrainer).toBe(true);
    // weightsRef follows the echo trainer format (echo-adapter://<skill>/<fp>).
    expect(sa.weightsRef).toMatch(/^echo-adapter:\/\//);
    expect(sa.rollbackRef).toContain(baseModel);
  });

  // ── falsifiable control 2: cheap-rung cohort (lightweight early return) → no adapter ────────
  it("CHEAP-rung cohort (output.contains -> memory/prompt/policy, rank 0) with dispatchByAdaptationMode=true returns lightweight receipt with NO skillAdapter", async () => {
    // output.contains judge kind -> isKnowledgeGap -> memory/prompt/policy (rank 0, lightweight).
    // The loop takes the lightweight early return before training — no adapter can be built.
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      dispatchByAdaptationMode: true
    });

    // Lightweight early return: outcome is lightweight-mode-selected.
    expect(receipt.outcome).toBe("lightweight-mode-selected");
    expect(receipt.stage).toBe("mode-selected-lightweight");
    expect(receipt.selectedAdaptationMode).toBe("memory/prompt/policy");
    // No adapter built — the early return exits before the weight-rung path.
    expect(receipt.skillAdapter).toBeUndefined();
    // No candidate, no gate, no trainerResult.
    expect(receipt.candidateModelId).toBeUndefined();
    expect(receipt.gate).toBeUndefined();
  });

  // ── falsifiable control 3: default path (no dispatchByAdaptationMode) → byte-identical ──────
  it("DEFAULT path (dispatchByAdaptationMode absent) is byte-identical — no skillAdapter on receipt, existing promote/reject behaviors unchanged", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";
    const evaluate = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);

    // Default path: dispatchByAdaptationMode is NOT set.
    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });

    // Existing behavior unchanged.
    expect(receipt.outcome).toBe("promoted");
    expect(receipt.stage).toBe("gated");
    // No adapter on the default path — byte-identical to pre-adapter code.
    expect(receipt.skillAdapter).toBeUndefined();
    // selectedAdaptationMode is still recorded as lineage (existing 4B behavior).
    expect(receipt.selectedAdaptationMode).toBeDefined();
  });

  // ── falsifiable control 4: adapter is promoted ONLY when gate passed (governed, not auto) ────
  it("adapter status is 'trained' (not 'promoted') when the loop's gate REJECTS the candidate — adapter is NEVER auto-promoted", async () => {
    // 50 correctness rows -> adapter/sparse (rank 3, weight rung).
    // The evaluator causes a regression: candidate fixes one holdout row but breaks another.
    const weightRows: OmegaWeakTaskDatasetRow[] = Array.from({ length: 50 }, (_, i) => ({
      protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
      rowId: `governed-${i + 1}`,
      fingerprint: `governed-${i + 1}-fp`,
      createdAt: "2026-06-02T00:00:00.000Z",
      capability: "reasoning.multi-step",
      judgeKind: "correctness",
      taskInput: `Problem ${i + 1}`,
      correction: `Solution ${i + 1}`,
      failedJudge: { kind: "correctness", reason: "wrong" },
      evidenceRefs: [`eval:governed-${i + 1}`],
      sourceExperienceId: `exp-governed-${i + 1}`
    }));

    const baseModel = "omega-default";
    // Baseline passes all held-out rows; candidate regresses one -> strict anti-forgetting rejects.
    const evaluate = evaluator((rowId, _modelId, isCandidate) => {
      if (!isCandidate) return true; // baseline passes everything
      // Candidate breaks the last row (rowId = "governed-50").
      return rowId !== "governed-50";
    }, baseModel);

    const receipt = await runOmegaSelfLearningLoop({
      rows: weightRows,
      baseModel,
      deps: {
        trainer: new EchoOmegaTrainer({ at: "2026-06-02T00:00:00.000Z" }),
        evaluate
        // default echo adapter trainer
      },
      policy: { minRowsPerCapability: 2, minTotalRows: 10 },
      holdoutRatio: 0.2,
      at: "2026-06-02T00:00:00.000Z",
      dispatchByAdaptationMode: true
    });

    // Gate rejected the candidate (regression).
    expect(receipt.outcome).toBe("rejected");
    expect(receipt.gate?.decision).toBe("reject");
    expect(receipt.selectedAdaptationMode).toBe("adapter/sparse");

    // Adapter was built but NOT promoted — the gate decision flows through promoteIf.
    expect(receipt.skillAdapter).toBeDefined();
    const sa = receipt.skillAdapter!;
    // status must be "trained" (not "promoted") — governed, not auto.
    expect(sa.status).toBe("trained");
    // weightsRef still present (training ran before the gate).
    expect(typeof sa.weightsRef).toBe("string");
    expect((sa.weightsRef ?? "").length).toBeGreaterThan(0);
    // rollbackRef is still captured.
    expect(sa.rollbackRef).toContain(baseModel);
  });
});

// ──── Recommended evaluator seam: real model-graded grader is the default when a model is
//      available; echo fallback (byte-identical, no spend) when nothing is wired ──────────────
//
// Falsifiable controls:
//   1. POSITIVE: a model-graded config (deterministic fake model via outputProvider) makes the
//      loop SCORE via the REAL pass-rate path — per-row .score populated, gate compared on it,
//      candidate PROMOTED on a real improvement. scoringPath reports "model-graded".
//   2. GOLDEN/no-op: with nothing model-graded wired, the resolver returns the echo evaluator
//      and the loop result is byte-identical (same fingerprint) to hand-building the echo
//      evaluator the old way. scoringPath reports "echo".
//   3. NEGATIVE: a candidate that FAILS the real model-graded evaluator (its outputs do not
//      match the corrections, or it regresses an earlier-passing row) is NOT promoted.

describe("omega self-learning loop — recommended model-graded evaluator seam", () => {
  // A deterministic fake "model": returns the row's correction verbatim for the CANDIDATE model
  // (so the real grader scores 1.0 / pass) and a wrong-but-nonempty string for the BASE model
  // (so the real grader scores low / fail). No network, no spend — purely a function of modelId.
  function fakeModelOutputs(baseModel: string) {
    return (row: OmegaWeakTaskDatasetRow, modelId: string): string => {
      if (modelId === baseModel) {
        // Base model fails: emit text that does not match the expected correction at all.
        return "BASE_MODEL_WRONG_ANSWER_xyz";
      }
      // Candidate (any non-base model id) emits the exact correction -> exact-match score 1.0.
      return row.correction;
    };
  }

  it("POSITIVE: injecting the model-graded evaluator makes the loop SCORE via the real pass-rate path and PROMOTE on a real improvement", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // Build the RECOMMENDED evaluator from a model-graded config (a deterministic fake model).
    // Because outputProvider is supplied, the resolver returns the REAL model-graded grader.
    const config = { baseModel, outputProvider: fakeModelOutputs(baseModel) };
    expect(omegaSelfLearningLoopScoringPath(config)).toBe("model-graded");
    const evaluate = resolveOmegaSelfLearningLoopEvaluator(config);

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });

    // Reached the gate via the real grader and PROMOTED (candidate matches corrections, base fails).
    expect(receipt.stage).toBe("gated");
    expect(receipt.outcome).toBe("promoted");
    expect(receipt.decision).toBe("promote");
    expect(receipt.gate?.comparedTasks).toBe(2);
    // Every held-out task improved: baseline (fake base model) failed, candidate (correction) passed.
    expect(receipt.gate?.improved).toHaveLength(2);
    expect(receipt.gate?.regressed).toHaveLength(0);

    // Prove it is the REAL pass-rate path, NOT echo: directly score the held-out rows and assert
    // the per-row `.score` field is populated by the grader (echo returns only `.passed`).
    const holdoutRows = receipt.provenance.holdoutRowIds
      .map((id) => rows.find((r) => r.rowId === id))
      .filter((r): r is OmegaWeakTaskDatasetRow => r !== undefined);
    const baselineScored = await evaluate(holdoutRows, baseModel);
    const candidateScored = await evaluate(holdoutRows, "candidate-xyz");
    for (const row of holdoutRows) {
      // Real grader populates a numeric score (echo never does).
      expect(typeof baselineScored[row.rowId]!.score).toBe("number");
      expect(typeof candidateScored[row.rowId]!.score).toBe("number");
      // Base model emits a wrong answer -> score 0 -> fail.
      expect(baselineScored[row.rowId]!.passed).toBe(false);
      expect(baselineScored[row.rowId]!.score).toBe(0);
      // Candidate emits the exact correction -> exact-match score 1.0 -> pass.
      expect(candidateScored[row.rowId]!.passed).toBe(true);
      expect(candidateScored[row.rowId]!.score).toBe(1);
    }
  });

  it("GOLDEN/no-op: with NO model wired the resolver returns the echo evaluator and the loop is byte-identical to hand-built echo", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // No outputs / outputProvider / scorer -> resolver falls back to echo (no spend).
    const config = { baseModel };
    expect(omegaSelfLearningLoopScoringPath(config)).toBe("echo");
    const resolved = resolveOmegaSelfLearningLoopEvaluator(config);

    // Both runs use deterministic deps; only the way `evaluate` was constructed differs.
    const viaResolver = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: resolved },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });

    // The OLD way: hand-build the echo evaluator directly.
    const handBuilt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: createOmegaSelfLearningLoopEchoEvaluator(baseModel) },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });

    // Byte-identical: the resolver's echo fallback is the SAME evaluator the loop used before.
    expect(viaResolver.fingerprint).toBe(handBuilt.fingerprint);
    expect(viaResolver.loopId).toBe(handBuilt.loopId);
    expect(viaResolver.outcome).toBe(handBuilt.outcome);
    expect(viaResolver.gate?.comparedTasks).toBe(handBuilt.gate?.comparedTasks);

    // Echo result shape: `.passed` set, `.score` NOT populated (vs the model-graded path above).
    const holdoutRows = viaResolver.provenance.holdoutRowIds
      .map((id) => rows.find((r) => r.rowId === id))
      .filter((r): r is OmegaWeakTaskDatasetRow => r !== undefined);
    const echoScored = await resolved(holdoutRows, baseModel);
    for (const row of holdoutRows) {
      expect(typeof echoScored[row.rowId]!.passed).toBe("boolean");
      expect(echoScored[row.rowId]!.score).toBeUndefined();
    }
  });

  it("NEGATIVE: a candidate that FAILS the real model-graded evaluator is NOT promoted", async () => {
    const rows = await weakRowsFromFailedRun(8);
    const baseModel = "omega-default";

    // Real model-graded grader, but a fake candidate that REGRESSES: the BASE model emits the
    // exact corrections (passes every held-out row) while the CANDIDATE emits a wrong answer
    // (fails them). Under strict anti-forgetting (maxRegressions=0) this MUST be rejected.
    const regressingProvider = (row: OmegaWeakTaskDatasetRow, modelId: string): string =>
      modelId === baseModel ? row.correction : "CANDIDATE_BROKE_IT_zzz";

    const config = { baseModel, outputProvider: regressingProvider };
    expect(omegaSelfLearningLoopScoringPath(config)).toBe("model-graded");
    const evaluate = resolveOmegaSelfLearningLoopEvaluator(config);

    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT
    });

    // The real grader scored a regression -> the gate rejects -> NOT promoted, base kept.
    expect(receipt.stage).toBe("gated");
    expect(receipt.outcome).toBe("rejected");
    expect(receipt.decision).toBe("reject");
    expect(receipt.gate?.regressed.length).toBeGreaterThan(0);
    expect(receipt.candidateModelId).toBeDefined();
    expect(receipt.provenance.rollbackModelId).toBe(baseModel);
    expect(receipt.summary).toContain("Rejected");
  });

  it("scorer-only and outputs-only configs also resolve to the real model-graded path", () => {
    const baseModel = "omega-default";
    // An injected LLM-judge scorer alone is a model -> model-graded.
    expect(
      omegaSelfLearningLoopScoringPath({ baseModel, scorer: () => 1 })
    ).toBe("model-graded");
    // A static outputs map alone is a model source -> model-graded.
    expect(
      omegaSelfLearningLoopScoringPath({ baseModel, outputs: { [baseModel]: {} } })
    ).toBe("model-graded");
    // Empty config -> echo fallback.
    expect(omegaSelfLearningLoopScoringPath({ baseModel })).toBe("echo");
  });
});

describe("omega self-learning loop — scored held-out results", () => {
  const baseModel = "omega-default";
  const scoredEvaluator =
    (result: (isCandidate: boolean) => OmegaHoldoutResult): OmegaSelfLearningLoopEvaluator =>
    (rows, modelId) => {
      const out: Record<string, OmegaHoldoutResult> = {};
      for (const row of rows) out[row.rowId] = result(modelId !== baseModel);
      return out;
    };
  const runScored = async (evaluate: OmegaSelfLearningLoopEvaluator, gate?: { maxRegressions?: number; minNetImprovement?: number }) =>
    runOmegaSelfLearningLoop({
      rows: await weakRowsFromFailedRun(8),
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      ...(gate !== undefined ? { gate } : {}),
      at: AT
    });

  it("does not list every held-out row as 'variance not assessed' when it scores each row once", async () => {
    const receipt = await runScored(evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel));
    expect(receipt.decision).toBe("promote");
    expect(receipt.gate?.reasons.join("\n")).not.toContain("variance not assessed");
  });

  it("writes a rejected receipt, not a throw, when the evaluator scores outside 0 to 1", async () => {
    const receipt = await runScored(scoredEvaluator((isCandidate) => (isCandidate ? { passed: true, score: 100 } : { passed: false, score: 0 })));
    const holdout = [...receipt.provenance.holdoutRowIds].sort();
    expect(holdout).toHaveLength(2);
    expect(receipt.stage).toBe("gated");
    expect(receipt.outcome).toBe("rejected");
    expect(receipt.decision).toBe("reject");
    expect(receipt.gate?.regressed).toEqual(holdout);
    for (const id of holdout) {
      expect(receipt.gate?.reasons).toContain(`task ${id}: candidate score is outside 0 to 1 (100); the gate rejects`);
    }
  });

  it("rejects a scored candidate against an unscored baseline: the loop's gate option takes no allowOneSidedScores", async () => {
    const evaluate = scoredEvaluator((isCandidate) => (isCandidate ? { passed: true, score: 1 } : { passed: false }));
    const policy = { maxRegressions: 0, allowOneSidedScores: true };
    for (const receipt of [await runScored(evaluate), await runScored(evaluate, policy)]) {
      const holdout = [...receipt.provenance.holdoutRowIds].sort();
      expect(receipt.decision).toBe("reject");
      expect(receipt.gate?.improved).toEqual([]);
      expect(receipt.gate?.regressed).toEqual(holdout);
      for (const id of holdout) {
        expect(receipt.gate?.reasons).toContain(`task ${id}: scored on the candidate only, so its score was not compared; counted as regressed`);
      }
    }
  });
});

describe("omega self-learning loop — post-run live fallback selection", () => {
  const baseModel = "omega-default";
  const searchKbTool: AgentSpecAvailableTool = {
    name: "search_kb",
    description: "Search knowledge base articles by topic.",
    inputSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
    annotations: { readOnly: true }
  };
  const searchFaqCacheTool: AgentSpecAvailableTool = {
    name: "search_faq_cache",
    description: "Search cached FAQ knowledge base articles by topic.",
    inputSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
    annotations: { readOnly: true }
  };
  const destructiveDeleteTool: AgentSpecAvailableTool = {
    name: "delete_kb_entry",
    description: "Delete a knowledge base article by topic.",
    inputSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
    annotations: { destructive: true }
  };
  const failureTrace: TraceEvent[] = [
    completedRunTraceEvent(1, "model.requested", {}),
    completedRunTraceEvent(2, "tool.started", { name: "search_kb" }),
    completedRunTraceEvent(3, "tool.finished", { name: "search_kb", ok: false, error: "timeout" }),
    completedRunTraceEvent(4, "tool.started", { name: "search_kb" }),
    completedRunTraceEvent(5, "tool.finished", { name: "search_kb", ok: false, error: "timeout" })
  ];
  const promotingHoldout = {
    baselineResults: { t1: { passed: false } },
    candidateResults: { t1: { passed: true } }
  };
  const rejectingHoldout = {
    baselineResults: { t1: { passed: true } },
    candidateResults: { t1: { passed: false } }
  };

  it("forwards availableTools in runPostRunAgentSpecSelfImprovement and runOmegaSelfLearningLoop and promotes on a passing holdout", async () => {
    const currentSpec: AgentSpec = { ...AGENT, tools: ["search_kb"] };
    const availableTools = [searchKbTool, searchFaqCacheTool, destructiveDeleteTool];
    const criteria = { toolFailureThreshold: 2, fallbackSelection: "live" as const };

    const direct = runPostRunAgentSpecSelfImprovement({
      currentSpec,
      traceEvents: failureTrace,
      criteria,
      availableTools,
      ...promotingHoldout,
      at: AT
    });
    expect(direct.signals).toEqual({ toolFailures: { search_kb: 2 }, toolCallsPerTurn: 2 });
    expect(direct.outcome.proposal.changes).toHaveLength(1);
    expect(direct.outcome.proposal.changes[0]?.detail).toMatchObject({
      kind: "add_fallback_tool",
      primaryTool: "search_kb",
      fallbackTool: "search_faq_cache",
      selection: { mode: "live" }
    });
    expect(direct.outcome.applied?.decision).toBe("promote");
    expect(direct.improvedSpec?.tools).toEqual(["search_kb", "search_faq_cache"]);
    expect(currentSpec.tools).toEqual(["search_kb"]);

    const rows = await weakRowsFromFailedRun(8);
    const promoteEval = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: promoteEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      agentSpecSelfImprovement: {
        currentSpec,
        traceEvents: failureTrace,
        criteria,
        availableTools
      }
    });

    expect(receipt.outcome).toBe("promoted");
    expect(receipt.agentSpecSelfImprovement?.outcome.proposal.changes).toHaveLength(1);
    expect(receipt.agentSpecSelfImprovement?.outcome.proposal.changes[0]?.detail).toMatchObject({
      kind: "add_fallback_tool",
      primaryTool: "search_kb",
      fallbackTool: "search_faq_cache",
      selection: { mode: "live" }
    });
    expect(receipt.agentSpecSelfImprovement?.outcome.applied?.decision).toBe("promote");
    expect(receipt.improvedAgentSpec?.tools).toEqual(["search_kb", "search_faq_cache"]);
    expect(currentSpec.tools).toEqual(["search_kb"]);
  });

  it("proposes the live fallback but withholds improvedAgentSpec when the held-out gate rejects", async () => {
    const currentSpec: AgentSpec = { ...AGENT, tools: ["search_kb"] };
    const availableTools = [searchKbTool, searchFaqCacheTool, destructiveDeleteTool];
    const criteria = { toolFailureThreshold: 2, fallbackSelection: "live" as const };

    const direct = runPostRunAgentSpecSelfImprovement({
      currentSpec,
      traceEvents: failureTrace,
      criteria,
      availableTools,
      ...rejectingHoldout,
      at: AT
    });
    expect(direct.outcome.proposal.changes).toHaveLength(1);
    expect(direct.outcome.proposal.changes[0]?.detail).toMatchObject({
      kind: "add_fallback_tool",
      fallbackTool: "search_faq_cache",
      selection: { mode: "live" }
    });
    expect(direct.outcome.applied?.decision).toBe("reject");
    expect(direct.improvedSpec).toBeUndefined();

    const rows = await weakRowsFromFailedRun(8);
    const rejectEval = evaluator((_rowId, _modelId, isCandidate) => !isCandidate, baseModel);
    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: rejectEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      agentSpecSelfImprovement: {
        currentSpec,
        traceEvents: failureTrace,
        criteria,
        availableTools
      }
    });
    expect(receipt.outcome).toBe("rejected");
    expect(receipt.agentSpecSelfImprovement?.outcome.proposal.changes).toHaveLength(1);
    expect(receipt.agentSpecSelfImprovement?.outcome.proposal.changes[0]?.detail).toMatchObject({
      kind: "add_fallback_tool",
      fallbackTool: "search_faq_cache",
      selection: { mode: "live" }
    });
    expect(receipt.agentSpecSelfImprovement?.outcome.applied?.decision).toBe("reject");
    expect(receipt.improvedAgentSpec).toBeUndefined();
  });

  it("refuses with no_tool_inventory when availableTools is omitted or empty in live mode", async () => {
    const currentSpec: AgentSpec = { ...AGENT, tools: ["search_kb"] };
    const criteria = { toolFailureThreshold: 2, fallbackSelection: "live" as const };

    for (const availableTools of [undefined, [] as readonly AgentSpecAvailableTool[]]) {
      const direct = runPostRunAgentSpecSelfImprovement({
        currentSpec,
        traceEvents: failureTrace,
        criteria,
        ...(availableTools !== undefined ? { availableTools } : {}),
        ...promotingHoldout,
        at: AT
      });
      expect(direct.outcome.proposal.changes).toEqual([]);
      expect(direct.outcome.proposal.fallbackRefusals).toEqual([
        expect.objectContaining({ primaryTool: "search_kb", code: "no_tool_inventory" })
      ]);
      expect(direct.improvedSpec).toBeUndefined();
    }

    const rows = await weakRowsFromFailedRun(8);
    const promoteEval = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    const receipt = await runOmegaSelfLearningLoop({
      rows,
      baseModel,
      deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: promoteEval },
      policy: { minRowsPerCapability: 2, minTotalRows: 3 },
      holdoutRatio: 0.25,
      at: AT,
      agentSpecSelfImprovement: {
        currentSpec,
        traceEvents: failureTrace,
        criteria
      }
    });
    expect(receipt.agentSpecSelfImprovement?.outcome.proposal.changes).toEqual([]);
    expect(receipt.agentSpecSelfImprovement?.outcome.proposal.fallbackRefusals).toEqual([
      expect.objectContaining({ primaryTool: "search_kb", code: "no_tool_inventory" })
    ]);
    expect(receipt.improvedAgentSpec).toBeUndefined();
  });

  it("deduplicates availableTools with first-entry-wins semantics", () => {
    const currentSpec: AgentSpec = { ...AGENT, tools: ["search_kb"] };
    const criteria = { toolFailureThreshold: 2, fallbackSelection: "live" as const };
    const destructiveDuplicate: AgentSpecAvailableTool = {
      name: "search_faq_cache",
      description: "Delete cached FAQ knowledge base articles by topic.",
      inputSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
      annotations: { destructive: true }
    };

    const firstValid = runPostRunAgentSpecSelfImprovement({
      currentSpec,
      traceEvents: failureTrace,
      criteria,
      availableTools: [searchKbTool, searchFaqCacheTool, destructiveDuplicate],
      ...promotingHoldout,
      at: AT
    });
    expect(firstValid.improvedSpec?.tools).toEqual(["search_kb", "search_faq_cache"]);

    const firstUnsafe = runPostRunAgentSpecSelfImprovement({
      currentSpec,
      traceEvents: failureTrace,
      criteria,
      availableTools: [searchKbTool, destructiveDuplicate, searchFaqCacheTool],
      ...promotingHoldout,
      at: AT
    });
    expect(firstUnsafe.outcome.proposal.changes).toEqual([]);
    expect(firstUnsafe.outcome.proposal.fallbackRefusals).toEqual([
      expect.objectContaining({ primaryTool: "search_kb", code: "no_fitting_tool" })
    ]);
    expect(firstUnsafe.improvedSpec).toBeUndefined();
  });

  it("keeps receipt fingerprints byte-identical and ignores availableTools unless fallbackSelection is live", async () => {
    const currentSpec: AgentSpec = { ...AGENT, tools: ["search_kb"] };
    const rows = await weakRowsFromFailedRun(8);
    const promoteEval = evaluator((_rowId, _modelId, isCandidate) => isCandidate, baseModel);
    const availableTools = [searchKbTool, searchFaqCacheTool, destructiveDeleteTool];

    const criteriaModes: readonly AgentSpecModificationCriteria[] = [
      { toolFailureThreshold: 2, fallbackTools: { search_kb: "configured_backup" } },
      { toolFailureThreshold: 2, fallbackSelection: "configured", fallbackTools: { search_kb: "configured_backup" } }
    ];
    for (const criteria of criteriaModes) {
      const withoutTools = await runOmegaSelfLearningLoop({
        rows,
        baseModel,
        deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: promoteEval },
        policy: { minRowsPerCapability: 2, minTotalRows: 3 },
        holdoutRatio: 0.25,
        at: AT,
        agentSpecSelfImprovement: { currentSpec, traceEvents: failureTrace, criteria }
      });
      const withTools = await runOmegaSelfLearningLoop({
        rows,
        baseModel,
        deps: { trainer: new EchoOmegaTrainer({ at: AT }), evaluate: promoteEval },
        policy: { minRowsPerCapability: 2, minTotalRows: 3 },
        holdoutRatio: 0.25,
        at: AT,
        agentSpecSelfImprovement: { currentSpec, traceEvents: failureTrace, criteria, availableTools }
      });
      expect(withTools.fingerprint).toBe(withoutTools.fingerprint);
      expect(withTools.improvedAgentSpec).toEqual(withoutTools.improvedAgentSpec);
      expect(withTools.agentSpecSelfImprovement).toEqual(withoutTools.agentSpecSelfImprovement);

      let getterReads = 0;
      const lazyTool: AgentSpecAvailableTool = { name: "search_faq_cache" };
      Object.defineProperty(lazyTool, "description", {
        enumerable: true,
        get() {
          getterReads += 1;
          return "should not be read outside live mode";
        }
      });
      runPostRunAgentSpecSelfImprovement({
        currentSpec,
        traceEvents: failureTrace,
        criteria,
        availableTools: [lazyTool],
        ...promotingHoldout,
        at: AT
      });
      expect(getterReads).toBe(0);
    }
  });
});
