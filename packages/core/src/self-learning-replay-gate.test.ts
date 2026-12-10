import { describe, expect, it } from "vitest";
import type { EvalSuite } from "./evals.js";
import type { OmegaWeakTaskDatasetRow } from "./learning-dataset.js";
import {
  assembleReplaySet,
  isOmegaSelfLearningReplayGate,
  OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL,
  omegaSelfLearningReplayGateToJson,
  runOmegaSelfLearningReplayGate,
  summarizeOmegaSelfLearningReplayGate
} from "./self-learning-replay-gate.js";
import type {
  OmegaHoldoutRowReplayEntry,
  OmegaRegressionSuiteReplayEntry,
  OmegaReplayFixture
} from "./self-learning-replay-gate.js";

// ---------------------------------------------------------------------------
// Helpers for constructing minimal fixture inputs
// ---------------------------------------------------------------------------

function makeRow(
  rowId: string,
  capability: string,
  taskInput = `task for ${rowId}`
): OmegaWeakTaskDatasetRow {
  return {
    protocol: "omega-weak-task-dataset-row/v0",
    rowId,
    fingerprint: rowId,
    createdAt: "2024-01-01T00:00:00.000Z",
    capability,
    judgeKind: "output.contains",
    taskInput,
    correction: `corrected ${rowId}`,
    failedJudge: { kind: "output.contains", reason: "missing term" },
    evidenceRefs: [],
    sourceExperienceId: `exp-${rowId}`
  };
}

function makeSuite(id: string, capability?: string): EvalSuite {
  return {
    id,
    name: `Suite ${id}`,
    description: `Regression suite ${id}`,
    cases: [],
    ...(capability !== undefined
      ? { metadata: { capability } }
      : { metadata: { source: "eval-result" } })
  };
}

/** An evaluator that passes any fixture whose fixtureId appears in `passingIds`. */
function makeEvaluator(passingIds: Set<string>) {
  return (fixture: OmegaReplayFixture) => ({
    passed: passingIds.has(fixture.fixtureId),
    score: passingIds.has(fixture.fixtureId) ? 1 : 0
  });
}

/** An evaluator that ALWAYS passes (all fixtures pass). */
const alwaysPassEvaluator = () => ({ passed: true, score: 1 });

/** An evaluator that ALWAYS fails (all fixtures fail). */
const alwaysFailEvaluator = () => ({ passed: false, score: 0 });

// ---------------------------------------------------------------------------
// falsifiable control 1: candidate fixes the current cohort but REGRESSES an
// earlier promoted competency → REJECT
// ---------------------------------------------------------------------------

describe("runOmegaSelfLearningReplayGate", () => {
  it("REJECTS a candidate that regresses an earlier promoted competency", () => {
    // Replay set: two fixtures from an earlier loop that the candidate must not forget.
    const fixtures: OmegaReplayFixture[] = [
      {
        fixtureId: "fix-loop1-row1",
        capability: "tool-calling",
        label: "earlier tool-calling task",
        kind: "holdout-row",
        sourceLoopId: "loop-1"
      },
      {
        fixtureId: "fix-loop1-row2",
        capability: "tool-calling",
        label: "another tool-calling task",
        kind: "holdout-row",
        sourceLoopId: "loop-1"
      }
    ];

    // Evaluator: BOTH earlier fixtures fail → the candidate regressed the "tool-calling"
    // competency that was previously promoted.
    const gate = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysFailEvaluator,
      candidateLabel: "candidate-v2"
    });

    expect(gate.decision).toBe("reject");
    expect(gate.immediateGateOnly).toBe(false);
    expect(gate.regressedCapabilities).toEqual(["tool-calling"]);
    expect(gate.passedCapabilities).toEqual([]);
    expect(gate.reasons.some((r) => r.includes("regressed"))).toBe(true);
    expect(gate.protocol).toBe(OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL);
  });

  // ---------------------------------------------------------------------------
  // falsifiable control 2: no earlier regression → PROMOTE
  // ---------------------------------------------------------------------------

  it("PROMOTES when no earlier competency regresses (all replay fixtures pass)", () => {
    const fixtures: OmegaReplayFixture[] = [
      {
        fixtureId: "fix-loop1-math",
        capability: "math-reasoning",
        label: "2+2=4 style task",
        kind: "holdout-row",
        sourceLoopId: "loop-1"
      },
      {
        fixtureId: "fix-loop2-code",
        capability: "code-generation",
        label: "write a sort function",
        kind: "regression-suite",
        sourceLoopId: "loop-2"
      }
    ];

    const gate = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysPassEvaluator,
      candidateLabel: "candidate-v3"
    });

    expect(gate.decision).toBe("promote");
    expect(gate.immediateGateOnly).toBe(false);
    expect(gate.regressedCapabilities).toEqual([]);
    expect(gate.passedCapabilities.sort()).toEqual(
      ["code-generation", "math-reasoning"].sort()
    );
    expect(
      gate.reasons.some((r) => r.includes("no regression"))
    ).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // falsifiable control 3: empty replay set → no escalation, immediate-gate-only,
  // never a false reject
  // ---------------------------------------------------------------------------

  it("PROMOTES with immediate-gate-only when replay set is empty (never a false reject)", () => {
    const gate = runOmegaSelfLearningReplayGate({
      replaySet: [],
      evaluate: alwaysFailEvaluator // evaluator never called
    });

    expect(gate.decision).toBe("promote");
    expect(gate.immediateGateOnly).toBe(true);
    expect(gate.replayFixtureCount).toBe(0);
    expect(gate.regressedCapabilities).toEqual([]);
    expect(gate.passedCapabilities).toEqual([]);
    expect(
      gate.reasons.some((r) => r.includes("immediate-gate-only"))
    ).toBe(true);
  });

  it("PROMOTES with immediate-gate-only when replay set is undefined", () => {
    const gate = runOmegaSelfLearningReplayGate({
      evaluate: alwaysFailEvaluator
    });

    expect(gate.decision).toBe("promote");
    expect(gate.immediateGateOnly).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Mixed pass / fail across capabilities
  // ---------------------------------------------------------------------------

  it("REJECTs when only ONE capability regresses (other passes)", () => {
    const fixtures: OmegaReplayFixture[] = [
      {
        fixtureId: "fix-a",
        capability: "capability-A",
        label: "A task",
        kind: "holdout-row",
        sourceLoopId: "loop-1"
      },
      {
        fixtureId: "fix-b",
        capability: "capability-B",
        label: "B task",
        kind: "holdout-row",
        sourceLoopId: "loop-1"
      }
    ];

    // capability-A passes; capability-B fails.
    const gate = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: makeEvaluator(new Set(["fix-a"]))
    });

    expect(gate.decision).toBe("reject");
    expect(gate.regressedCapabilities).toEqual(["capability-B"]);
    expect(gate.passedCapabilities).toEqual(["capability-A"]);
  });

  it("PROMOTEs with strict default when all fixtures pass", () => {
    const fixtures: OmegaReplayFixture[] = [
      {
        fixtureId: "fix-x",
        capability: "tool-calling",
        label: "x",
        kind: "holdout-row",
        sourceLoopId: "loop-2"
      }
    ];

    const gate = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysPassEvaluator
    });

    expect(gate.decision).toBe("promote");
    expect(gate.maxRegressionFraction).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // maxRegressionFraction threshold
  // ---------------------------------------------------------------------------

  it("PROMOTEs when failure fraction is within the allowed maxRegressionFraction", () => {
    // 3 fixtures in same capability; 1 fails → fraction = 1/3 ≈ 0.33
    const fixtures: OmegaReplayFixture[] = ["fix-1", "fix-2", "fix-3"].map(
      (id) => ({
        fixtureId: id,
        capability: "reasoning",
        label: id,
        kind: "holdout-row" as const,
        sourceLoopId: "loop-1"
      })
    );

    const gate = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      // only fix-1 and fix-2 pass; fix-3 fails → fraction = 1/3
      evaluate: makeEvaluator(new Set(["fix-1", "fix-2"])),
      maxRegressionFraction: 0.4 // 40% allowed
    });

    expect(gate.decision).toBe("promote");
  });

  it("REJECTs when failure fraction EXCEEDS maxRegressionFraction", () => {
    const fixtures: OmegaReplayFixture[] = ["fix-1", "fix-2", "fix-3"].map(
      (id) => ({
        fixtureId: id,
        capability: "reasoning",
        label: id,
        kind: "holdout-row" as const,
        sourceLoopId: "loop-1"
      })
    );

    const gate = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      // 2/3 fail → fraction = 0.67
      evaluate: makeEvaluator(new Set(["fix-1"])),
      maxRegressionFraction: 0.4 // 40% allowed — 67% exceeds it
    });

    expect(gate.decision).toBe("reject");
    expect(gate.regressedCapabilities).toEqual(["reasoning"]);
  });

  // ---------------------------------------------------------------------------
  // Receipt structure & determinism
  // ---------------------------------------------------------------------------

  it("returns a gate with all required fields and a stable fingerprint", () => {
    const fixtures: OmegaReplayFixture[] = [
      {
        fixtureId: "fix-stable",
        capability: "summarization",
        label: "stable task",
        kind: "holdout-row",
        sourceLoopId: "loop-3"
      }
    ];

    const gate1 = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysPassEvaluator,
      at: "2024-06-01T00:00:00.000Z"
    });
    const gate2 = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysPassEvaluator,
      at: "2024-06-01T00:00:00.000Z"
    });

    expect(gate1.fingerprint).toBe(gate2.fingerprint);
    expect(gate1.gateId).toBe(gate2.gateId);
    expect(gate1.protocol).toBe(OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL);
    expect(typeof gate1.gateId).toBe("string");
    expect(gate1.gateId.startsWith("replay-gate-")).toBe(true);
    expect(gate1.competencyResults).toHaveLength(1);
    expect(gate1.competencyResults[0]?.capability).toBe("summarization");
    expect(gate1.competencyResults[0]?.passed).toBe(true);
  });

  it("fingerprint changes when result changes", () => {
    const fixtures: OmegaReplayFixture[] = [
      {
        fixtureId: "fix-y",
        capability: "code",
        label: "y",
        kind: "holdout-row",
        sourceLoopId: "loop-1"
      }
    ];

    const gatePass = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysPassEvaluator,
      at: "2024-01-01T00:00:00.000Z"
    });
    const gateFail = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysFailEvaluator,
      at: "2024-01-01T00:00:00.000Z"
    });

    expect(gatePass.fingerprint).not.toBe(gateFail.fingerprint);
    expect(gatePass.decision).toBe("promote");
    expect(gateFail.decision).toBe("reject");
  });

  // ---------------------------------------------------------------------------
  // isOmegaSelfLearningReplayGate guard
  // ---------------------------------------------------------------------------

  it("isOmegaSelfLearningReplayGate correctly identifies gate artifacts", () => {
    const gate = runOmegaSelfLearningReplayGate({ evaluate: alwaysPassEvaluator });
    expect(isOmegaSelfLearningReplayGate(gate)).toBe(true);
    expect(isOmegaSelfLearningReplayGate(null)).toBe(false);
    expect(isOmegaSelfLearningReplayGate({ protocol: "wrong" })).toBe(false);
    expect(
      isOmegaSelfLearningReplayGate({ protocol: OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL })
    ).toBe(false); // missing fingerprint + decision
  });

  // ---------------------------------------------------------------------------
  // serialisation helpers
  // ---------------------------------------------------------------------------

  it("omegaSelfLearningReplayGateToJson returns a plain JSON object", () => {
    const gate = runOmegaSelfLearningReplayGate({ evaluate: alwaysPassEvaluator });
    const json = omegaSelfLearningReplayGateToJson(gate);
    expect(typeof json).toBe("object");
    expect(json.protocol).toBe(OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL);
    expect(JSON.stringify(json)).toBeTruthy();
  });

  it("summarizeOmegaSelfLearningReplayGate returns a concise summary", () => {
    const gate = runOmegaSelfLearningReplayGate({ evaluate: alwaysPassEvaluator });
    const summary = summarizeOmegaSelfLearningReplayGate(gate);
    expect(summary.gateId).toBe(gate.gateId);
    expect(summary.decision).toBe(gate.decision);
    expect(typeof summary.replayFixtureCount).toBe("number");
    // summary should be smaller than full gate (no competencyResults)
    expect(Object.keys(summary).length).toBeLessThan(
      Object.keys(omegaSelfLearningReplayGateToJson(gate)).length
    );
  });
});

// ---------------------------------------------------------------------------
// assembleReplaySet
// ---------------------------------------------------------------------------

describe("assembleReplaySet", () => {
  it("returns an empty array when no inputs are provided", () => {
    expect(assembleReplaySet({})).toEqual([]);
    expect(assembleReplaySet({ holdoutRows: [], regressionSuites: [] })).toEqual([]);
  });

  it("converts holdout rows to fixtures with correct fields", () => {
    const entries: OmegaHoldoutRowReplayEntry[] = [
      { row: makeRow("row-1", "summarization"), loopId: "loop-1" },
      {
        row: makeRow("row-2", "code-gen", "write a hello world"),
        loopId: "loop-2",
        fixtureId: "custom-fixture-id"
      }
    ];

    const fixtures = assembleReplaySet({ holdoutRows: entries });

    expect(fixtures).toHaveLength(2);

    const f0 = fixtures[0]!;
    expect(f0.capability).toBe("summarization");
    expect(f0.kind).toBe("holdout-row");
    expect(f0.sourceLoopId).toBe("loop-1");
    expect(f0.fixtureId).toBe("replay-loop-1-row-1");
    expect(f0.label).toBe("task for row-1"); // taskInput sliced to 200 chars

    const f1 = fixtures[1]!;
    expect(f1.fixtureId).toBe("custom-fixture-id");
    expect(f1.capability).toBe("code-gen");
    expect(f1.label).toBe("write a hello world");
  });

  it("converts regression suites to fixtures with correct fields", () => {
    const entries: OmegaRegressionSuiteReplayEntry[] = [
      {
        suite: makeSuite("suite-alpha", "tool-calling"),
        loopId: "loop-3"
      },
      {
        suite: makeSuite("suite-beta"),
        loopId: "loop-4",
        fixtureId: "my-fixture"
      }
    ];

    const fixtures = assembleReplaySet({ regressionSuites: entries });

    expect(fixtures).toHaveLength(2);

    const f0 = fixtures[0]!;
    expect(f0.capability).toBe("tool-calling"); // from suite.metadata.capability
    expect(f0.kind).toBe("regression-suite");
    expect(f0.sourceLoopId).toBe("loop-3");
    expect(f0.evalSuiteId).toBe("suite-alpha");

    const f1 = fixtures[1]!;
    expect(f1.fixtureId).toBe("my-fixture");
    expect(f1.capability).toBe("eval-result"); // metadata.source fallback
  });

  it("mixes holdout rows and regression suites correctly", () => {
    const fixtures = assembleReplaySet({
      holdoutRows: [{ row: makeRow("r1", "cap-A"), loopId: "loop-1" }],
      regressionSuites: [{ suite: makeSuite("s1", "cap-B"), loopId: "loop-2" }]
    });

    expect(fixtures).toHaveLength(2);
    expect(fixtures.map((f) => f.kind).sort()).toEqual(
      ["holdout-row", "regression-suite"].sort()
    );
    expect(fixtures.map((f) => f.capability).sort()).toEqual(["cap-A", "cap-B"].sort());
  });

  it("assembled fixtures feed into the gate correctly (end-to-end)", () => {
    const holdoutRows: OmegaHoldoutRowReplayEntry[] = [
      { row: makeRow("old-r1", "math"), loopId: "loop-1" },
      { row: makeRow("old-r2", "math"), loopId: "loop-1" }
    ];

    const fixtures = assembleReplaySet({ holdoutRows });

    // Candidate passes both → promote.
    const passGate = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysPassEvaluator
    });
    expect(passGate.decision).toBe("promote");

    // Candidate fails both → reject (earlier "math" competency regressed).
    const failGate = runOmegaSelfLearningReplayGate({
      replaySet: fixtures,
      evaluate: alwaysFailEvaluator
    });
    expect(failGate.decision).toBe("reject");
    expect(failGate.regressedCapabilities).toEqual(["math"]);
  });

  it("label is truncated to 200 chars for long taskInputs", () => {
    const longInput = "x".repeat(300);
    const fixtures = assembleReplaySet({
      holdoutRows: [
        { row: makeRow("long-row", "cap", longInput), loopId: "loop-1" }
      ]
    });
    expect(fixtures[0]!.label.length).toBe(200);
  });
});
