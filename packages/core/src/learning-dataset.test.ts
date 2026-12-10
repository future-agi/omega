import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryEvalRegistry } from "./eval-registry.js";
import { createLearningExperiencesFromEvalRunRecord, type LearningExperience } from "./learning.js";
import {
  FileWeakTaskDatasetStore,
  InMemoryWeakTaskDatasetStore,
  OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
  type OmegaWeakTaskDatasetRow,
  isOmegaWeakTaskDatasetRow,
  weakTaskDatasetRowsFromLearningExperiences,
  weakTaskDatasetToJsonl
} from "./learning-dataset.js";
import { OMEGA_LEARNING_GENEALOGY_PROTOCOL } from "./learning-genealogy.js";
import {
  OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
  type OmegaSelfLearningLoopReceipt
} from "./self-learning-loop.js";
import type { AgentSpec, JsonObject, TraceEvent } from "./types.js";

const AGENT: AgentSpec = {
  id: "support-agent",
  name: "Support Agent",
  instructions: "Answer policy questions with citations.",
  model: "omega-default"
};

async function failedEvalRun() {
  const registry = new InMemoryEvalRegistry();
  const suite = {
    id: "support-regression",
    cases: [
      { id: "missing-citation", input: "Answer with a cited policy." },
      { id: "good-answer", input: "Cite the refund policy." }
    ]
  };
  return registry.recordRun({
    suite,
    agent: AGENT,
    result: {
      id: suite.id,
      passed: false,
      score: 0.625,
      passedCases: 1,
      failedCases: 1,
      caseResults: [
        {
          id: "missing-citation",
          input: "Answer with a cited policy.",
          passed: false,
          score: 0.25,
          runId: "run_weak_1",
          traceId: "trace_weak_1",
          output: {
            id: "run_weak_1",
            agentId: AGENT.id,
            sessionId: "eval-support-regression-missing-citation",
            content: "The policy allows it.",
            messages: [],
            toolResults: [
              {
                id: "tool_weak_1",
                name: "policy_search",
                ok: false,
                content: null,
                error: "missing citation index"
              }
            ],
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
          traceEvents: [
            traceEvent("trace-route-experimental", "trace_weak_1", "run_weak_1", "model.route.policy_applied", {
              routeId: "experimental-citation-route",
              selectedModel: "omega-fast-no-citations",
              priorModelRef: "omega-default",
              nonDefault: true
            }),
            traceEvent("trace-tool-policy-search-failed", "trace_weak_1", "run_weak_1", "tool.finished", {
              skillAdapter: "policy_search",
              adapterVersion: "2026.06.bad",
              ok: false
            })
          ],
          tags: ["citation", "release"]
        },
        {
          id: "good-answer",
          input: "Cite the refund policy.",
          passed: true,
          score: 1,
          runId: "run_weak_2",
          traceId: "trace_weak_2",
          output: {
            id: "run_weak_2",
            agentId: AGENT.id,
            sessionId: "eval-support-regression-good-answer",
            content: "Source: refund policy section 4.",
            messages: [],
            toolResults: [],
            learningItems: [],
            memoriesWritten: [],
            traceId: "trace_weak_2"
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
        }
      ]
    }
  });
}

function traceEvent(
  id: string,
  traceId: string,
  runId: string,
  kind: TraceEvent["kind"],
  data: JsonObject
): TraceEvent {
  return {
    id,
    traceId,
    runId,
    kind,
    timestamp: "2026-06-02T00:00:00.000Z",
    data
  };
}

function receipt(overrides: {
  loopId: string;
  outcome: OmegaSelfLearningLoopReceipt["outcome"];
  capability: string;
  cohortFingerprint?: string;
  candidateModelId?: string;
  at?: string;
}): OmegaSelfLearningLoopReceipt {
  const cohortFingerprint = overrides.cohortFingerprint ?? "cohort-citation-v1";
  return {
    protocol: OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
    loopId: overrides.loopId,
    fingerprint: `fp-${overrides.loopId}`,
    at: overrides.at ?? "2026-06-02T00:00:00.000Z",
    stage: overrides.outcome === "promoted" ? "gated" : "not-ready",
    outcome: overrides.outcome,
    baseModel: "omega-default",
    readiness: {
      readyForTraining: true,
      selectedRowCount: 4,
      readyCapabilities: [overrides.capability],
      reasons: []
    },
    provenance: {
      cohortFingerprint,
      cohortId: `cohort-${overrides.loopId}`,
      holdoutRatio: 0.2,
      trainRowIds: ["row-train-1", "row-train-2", "row-train-3"],
      holdoutRowIds: ["row-holdout-1"],
      sourceExperienceIds: ["support-regression:missing-citation"],
      evidenceRefs: ["eval:support-regression"],
      rollbackModelId: "omega-default"
    },
    ...(overrides.candidateModelId !== undefined ? { candidateModelId: overrides.candidateModelId } : {}),
    reasons: [],
    summary: `${overrides.outcome} ${overrides.capability}`
  };
}

function withTraceAndLineage(
  experiences: readonly LearningExperience[],
  run: Awaited<ReturnType<typeof failedEvalRun>>,
  receipts: readonly OmegaSelfLearningLoopReceipt[]
): LearningExperience[] {
  const failedCase = run.result.caseResults.find((caseResult) => caseResult.id === "missing-citation");
  if (failedCase === undefined) {
    throw new Error("missing failed case");
  }
  return experiences.map((experience) => {
    if (experience.metadata?.caseId !== "missing-citation") {
      return experience;
    }
    return {
      ...experience,
      metadata: {
        ...experience.metadata,
        runOutput: failedCase.output,
        traceEvents: failedCase.traceEvents,
        learningGenealogyReceipts: receipts
      } as unknown as JsonObject
    };
  });
}

describe("weak-task dataset store", () => {
  it("lands a trainable row from a failed eval run via the real emitter and stores it idempotently", async () => {
    const run = await failedEvalRun();

    // REAL emitter path: includePassedCases so the emitter yields both cases.
    const experiences = createLearningExperiencesFromEvalRunRecord(run, {
      includePassedCases: true,
      ownerId: "eval-owner",
      releaseId: "release_weak_1"
    });
    expect(experiences).toHaveLength(2);
    expect(experiences.some((experience) => experience.outcome === "succeeded")).toBe(true);

    // Only the failed, correction-bearing experience becomes a weak-task row.
    const rows = weakTaskDatasetRowsFromLearningExperiences(experiences, {
      createdAt: "2026-06-02T00:00:00.000Z",
      source: "support-regression-eval"
    });
    expect(rows).toHaveLength(1);

    const row = rows[0];
    if (row === undefined) {
      throw new Error("expected a weak-task row");
    }
    expect(isOmegaWeakTaskDatasetRow(row)).toBe(true);
    expect(row.protocol).toBe(OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL);
    expect(row.capability).toBe("support-regression");
    expect(row.judgeKind).toBe("output.contains");
    expect(row.correction).toContain("output.contains");
    expect(row.correction).toContain("support-regression/missing-citation");
    expect(row.failedJudge).toMatchObject({
      kind: "output.contains",
      required: true,
      reason: "Output contained 0/1 expected text fragment(s)."
    });
    expect(row.taskInput.length).toBeGreaterThan(0);
    expect(row.evidenceRefs).toContain(`eval:${run.id}`);
    expect(row.sourceExperienceId).toBe(`${run.id}:missing-citation`);
    expect(Object.hasOwn(row, "causalAttribution")).toBe(false);
    expect(Object.hasOwn(row, "learningGenealogy")).toBe(false);

    const store = new InMemoryWeakTaskDatasetStore();
    const saved = await store.save(row);
    expect(saved.fingerprint).toBe(row.fingerprint);

    // Idempotent save by fingerprint: re-saving the same fingerprint with a
    // later createdAt does not duplicate or overwrite.
    const laterRow: OmegaWeakTaskDatasetRow = { ...row, createdAt: "2030-01-01T00:00:00.000Z" };
    const resaved = await store.save(laterRow);
    expect(resaved.createdAt).toBe(row.createdAt);

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(await store.get(row.fingerprint)).toMatchObject({ rowId: row.rowId });

    // Capability + judgeKind filters.
    expect(await store.list({ capability: "support-regression" })).toHaveLength(1);
    expect(await store.list({ capability: "other" })).toHaveLength(0);
    expect(await store.list({ judgeKind: "output.contains" })).toHaveLength(1);
    expect(await store.list({ judgeKind: "tool.success" })).toHaveLength(0);
  });

  it("attaches computed causal attribution and promoted lineage when a failed eval row carries trace and loop receipts", async () => {
    const run = await failedEvalRun();
    const experiences = createLearningExperiencesFromEvalRunRecord(run, {
      includePassedCases: true,
      ownerId: "eval-owner",
      releaseId: "release_weak_1"
    });
    const lineageReceipts = [
      receipt({
        loopId: "loop-citation-v2",
        outcome: "promoted",
        capability: "support-regression",
        candidateModelId: "candidate-citation-v2",
        at: "2026-06-02T00:00:00.000Z"
      }),
      receipt({
        loopId: "loop-citation-v3",
        outcome: "promoted",
        capability: "support-regression",
        candidateModelId: "candidate-citation-v3",
        at: "2026-06-03T00:00:00.000Z"
      })
    ];

    const rows = weakTaskDatasetRowsFromLearningExperiences(
      withTraceAndLineage(experiences, run, lineageReceipts),
      {
        createdAt: "2026-06-04T00:00:00.000Z",
        source: "support-regression-eval"
      }
    );

    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("expected a weak-task row");
    }

    const attribution = row.causalAttribution;
    expect(attribution).toBeDefined();
    expect(attribution?.runId).toBe("run_weak_1");
    expect(attribution?.traceId).toBe("trace_weak_1");
    expect(attribution?.attributedAt).toBe("2026-06-04T00:00:00.000Z");

    const top = attribution?.candidates[0];
    expect(top).toMatchObject({
      id: "ca-skill_adapter-84f5077393df3724",
      kind: "skill_adapter",
      artifactId: "policy_search",
      score: 0.85,
      rollbackRef: {
        opKind: "retire_adapter",
        targetId: "policy_search",
        secondaryRef: "2026.06.bad"
      },
      evidenceEventIds: ["trace-tool-policy-search-failed"]
    });
    expect(attribution?.candidates.find((candidate) => candidate.id === "ca-route_decision-5cf40d25767e0608")).toMatchObject({
      kind: "route_decision",
      artifactId: "experimental-citation-route",
      score: 0.75,
      evidenceEventIds: ["trace-route-experimental"]
    });

    const genealogy = row.learningGenealogy;
    expect(genealogy).toBeDefined();
    expect(genealogy?.protocol).toBe(OMEGA_LEARNING_GENEALOGY_PROTOCOL);
    expect(genealogy?.inputCount).toBe(2);
    expect(genealogy?.promotedCapabilities).toEqual(["support-regression"]);

    const firstPromotion = genealogy?.nodes.find((node) => node.candidateModelId === "candidate-citation-v2");
    const secondPromotion = genealogy?.nodes.find((node) => node.candidateModelId === "candidate-citation-v3");
    expect(firstPromotion).toBeDefined();
    expect(secondPromotion).toBeDefined();
    expect(firstPromotion?.isHead).toBe(false);
    expect(firstPromotion?.supersededBy).toBe(secondPromotion?.nodeId);
    expect(secondPromotion?.isHead).toBe(true);
    expect(secondPromotion?.supersedes).toBe(firstPromotion?.nodeId);
    expect(genealogy?.heads["support-regression"]).toBe(secondPromotion?.nodeId);
    expect(genealogy?.supersedes).toEqual([
      {
        from: secondPromotion?.nodeId,
        to: firstPromotion?.nodeId,
        capability: "support-regression"
      }
    ]);
  });

  it("emits exactly one JSON object per line for trainable export", async () => {
    const run = await failedEvalRun();
    const experiences = createLearningExperiencesFromEvalRunRecord(run, { includePassedCases: true });
    const rows = weakTaskDatasetRowsFromLearningExperiences(experiences);
    expect(rows).toHaveLength(1);

    const jsonl = weakTaskDatasetToJsonl(rows);
    const lines = jsonl.split("\n").filter(Boolean);
    expect(lines).toHaveLength(rows.length);
    expect(jsonl.endsWith("\n")).toBe(false);
    for (const line of lines) {
      const parsed = JSON.parse(line) as unknown;
      expect(isOmegaWeakTaskDatasetRow(parsed)).toBe(true);
    }
  });

  it("persists across reload and stays idempotent on the file store", async () => {
    const run = await failedEvalRun();
    const experiences = createLearningExperiencesFromEvalRunRecord(run, { includePassedCases: true });
    const rows = weakTaskDatasetRowsFromLearningExperiences(experiences, {
      createdAt: "2026-06-02T00:00:00.000Z"
    });
    const row = rows[0];
    if (row === undefined) {
      throw new Error("expected a weak-task row");
    }

    const dir = await mkdtemp(path.join(tmpdir(), "omega-weak-task-"));
    const filePath = path.join(dir, "weak-task-dataset.json");

    const store = new FileWeakTaskDatasetStore(filePath);
    await store.save(row);

    // Fresh store instance reading the same file proves the row was durable.
    const reloaded = new FileWeakTaskDatasetStore(filePath);
    expect(await reloaded.list()).toHaveLength(1);
    expect(await reloaded.get(row.fingerprint)).toMatchObject({ rowId: row.rowId });

    // Re-saving the same fingerprint after a reload does not duplicate on disk.
    await reloaded.save(row);
    const afterResave = new FileWeakTaskDatasetStore(filePath);
    expect(await afterResave.list({ capability: "support-regression" })).toHaveLength(1);
  });
});
