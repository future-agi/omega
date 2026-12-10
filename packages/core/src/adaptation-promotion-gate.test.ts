import { describe, expect, it } from "vitest";
import {
  OMEGA_ADAPTATION_PROMOTION_GATE_PROTOCOL,
  createOmegaAdaptationPromotionGate,
  isOmegaAdaptationPromotionGate,
  parseOmegaAdaptationPromotionGate,
  summarizeOmegaAdaptationPromotionGate,
  type OmegaHoldoutResult
} from "./index.js";

const r = (passed: boolean): OmegaHoldoutResult => ({ passed });

describe("createOmegaAdaptationPromotionGate", () => {
  it("promotes a candidate that improves with no regressions", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: r(true), t3: r(false) },
      candidate: { t1: r(true), t2: r(true), t3: r(true) }
    });
    expect(gate.protocol).toBe(OMEGA_ADAPTATION_PROMOTION_GATE_PROTOCOL);
    expect(gate.decision).toBe("promote");
    expect(gate.improved).toEqual(["t1", "t3"]);
    expect(gate.regressed).toEqual([]);
    expect(gate.netImprovement).toBe(2);
  });

  it("rejects on ANY regression by default (strict anti-forgetting), even with net improvement", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: r(true), t3: r(true) },
      candidate: { t1: r(true), t2: r(true), t3: r(false) } // gained t1, lost t3
    });
    expect(gate.regressed).toEqual(["t3"]);
    expect(gate.netImprovement).toBe(0);
    expect(gate.decision).toBe("reject");
    expect(gate.reasons.join(" ")).toContain("anti-forgetting");
  });

  it("rejects when no task is compared, even with minNetImprovement 0", () => {
    const disjoint = createOmegaAdaptationPromotionGate({
      baseline: { a: r(true) },
      candidate: { b: r(true) },
      minNetImprovement: 0
    });
    expect(disjoint.comparedTasks).toBe(0);
    expect(disjoint.decision).toBe("reject");
    expect(disjoint.reasons).toContain("no holdout task is present on both sides, so nothing was compared");

    const empty = createOmegaAdaptationPromotionGate({ baseline: {}, candidate: {}, minNetImprovement: 0 });
    expect(empty.decision).toBe("reject");
  });

  it("allows a regression budget when configured", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: r(false), t3: r(true) },
      candidate: { t1: r(true), t2: r(true), t3: r(false) }, // +2, -1
      maxRegressions: 1,
      minNetImprovement: 1
    });
    expect(gate.improved.length).toBe(2);
    expect(gate.regressed).toEqual(["t3"]);
    expect(gate.netImprovement).toBe(1);
    expect(gate.decision).toBe("promote");
  });

  it("rejects when net improvement is below the threshold", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(true), t2: r(true) },
      candidate: { t1: r(true), t2: r(true) } // no change
    });
    expect(gate.netImprovement).toBe(0);
    expect(gate.decision).toBe("reject");
    expect(gate.unchanged).toEqual(["t1", "t2"]);
  });

  it("surfaces holdout mismatches (tasks on only one side)", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), only_base: r(true) },
      candidate: { t1: r(true), only_cand: r(true) }
    });
    expect(gate.comparedTasks).toBe(1);
    expect(gate.unmatched.sort()).toEqual(["only_base", "only_cand"]);
  });

  it("is deterministic and round-trips guard/parse + summary", () => {
    const input = { baseline: { a: r(false), b: r(true) }, candidate: { a: r(true), b: r(true) }, at: "2026-06-02T00:00:00.000Z" };
    const g1 = createOmegaAdaptationPromotionGate(input);
    const g2 = createOmegaAdaptationPromotionGate(input);
    expect(g2.fingerprint).toBe(g1.fingerprint);
    expect(g2.gateId).toBe(g1.gateId);
    expect(isOmegaAdaptationPromotionGate(g1)).toBe(true);
    expect(parseOmegaAdaptationPromotionGate(g1)).toBe(g1);
    expect(summarizeOmegaAdaptationPromotionGate(g1)).toMatchObject({ decision: "promote", netImprovement: 1 });
    expect(() => parseOmegaAdaptationPromotionGate({ protocol: "nope" })).toThrow();
  });
});

describe.each(["baseline", "candidate"] as const)("DA-31: invalid %s pass/fail results", (side) => {
  const invalidResults: { label: string; result: unknown }[] = [
    { label: "string false", result: { passed: "false" } },
    { label: "string true", result: { passed: "true" } },
    { label: "number one", result: { passed: 1 } },
    { label: "number zero", result: { passed: 0 } },
    { label: "null passed", result: { passed: null } },
    { label: "missing passed", result: {} },
    { label: "misspelled passed", result: { pass: true } },
    { label: "inherited passed", result: Object.create({ passed: true }) },
    { label: "null result", result: null },
    { label: "undefined result", result: undefined }
  ];

  it.each(invalidResults)("requires an own boolean passed ($label)", ({ result }) => {
    const input = { baseline: { t1: r(false) }, candidate: { t1: r(true) } };
    input[side].t1 = result as OmegaHoldoutResult;
    const run = () => createOmegaAdaptationPromotionGate(input);
    expect(run).toThrow(TypeError);
    expect(run).toThrow(`${side}: task t1: passed must be true or false`);
  });

  it("validates unmatched tasks before comparing", () => {
    const input: { baseline: Record<string, OmegaHoldoutResult>; candidate: Record<string, OmegaHoldoutResult> } = {
      baseline: { t1: r(false) },
      candidate: { t1: r(true) }
    };
    input[side].unmatched = { passed: "false" } as unknown as OmegaHoldoutResult;
    const run = () => createOmegaAdaptationPromotionGate(input);
    expect(run).toThrow(TypeError);
    expect(run).toThrow(`${side}: task unmatched: passed must be true or false`);
  });
});

describe("KI-83: score-aware comparison", () => {
  const s = (passed: boolean, score: number): OmegaHoldoutResult => ({ passed, score });
  const runs = (passed: boolean, scores: readonly number[]): OmegaHoldoutResult => ({ passed, scores });

  it("counts a score drop beyond the tolerance as a regression even when both sides pass", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: s(true, 0.9) },
      candidate: { t1: r(true), t2: s(true, 0.5) }
    });
    expect(gate.improved).toEqual(["t1"]);
    expect(gate.regressed).toEqual(["t2"]);
    expect(gate.decision).toBe("reject");
    expect(gate.scoreTolerance).toBe(0.05);
    expect(gate.maxScoreVariance).toBe(0.05);
    expect(gate.scoreComparisons).toHaveLength(1);
    expect(gate.scoreComparisons![0]).toMatchObject({ taskId: "t2", outcome: "regressed", baselineRuns: 1, candidateRuns: 1 });
    expect(gate.scoreComparisons![0]!.baselineMean).toBeCloseTo(0.9);
    expect(gate.scoreComparisons![0]!.candidateMean).toBeCloseTo(0.5);
    expect(gate.reasons.join(" ")).toContain("t2");
  });

  it("keeps a score drop within the tolerance unchanged", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: s(true, 0.9) },
      candidate: { t1: r(true), t2: s(true, 0.87) }
    });
    expect(gate.unchanged).toEqual(["t2"]);
    expect(gate.decision).toBe("promote");
    expect(gate.scoreComparisons).toEqual([expect.objectContaining({ taskId: "t2", outcome: "unchanged" })]);
  });

  it("never counts a higher score without a pass flip as an improvement", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: s(true, 0.5), t2: s(false, 0.1) },
      candidate: { t1: s(true, 0.9), t2: s(false, 0.6) }
    });
    expect(gate.improved).toEqual([]);
    expect(gate.unchanged).toEqual(["t1", "t2"]);
    expect(gate.netImprovement).toBe(0);
    expect(gate.decision).toBe("reject");
    expect(gate.scoreComparisons!.map((c) => c.outcome)).toEqual(["unchanged", "unchanged"]);
  });

  it("compares the mean over repeated runs", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: runs(true, [0.8, 0.8, 0.8]) },
      candidate: { t0: r(true), t1: runs(true, [0.7, 0.7, 0.7]) }
    });
    expect(gate.improved).toEqual(["t0"]);
    expect(gate.regressed).toEqual(["t1"]);
    expect(gate.decision).toBe("reject");
    const [cmp] = gate.scoreComparisons!;
    expect(cmp).toMatchObject({ taskId: "t1", outcome: "regressed", baselineRuns: 3, candidateRuns: 3 });
    expect(cmp!.baselineMean).toBeCloseTo(0.8);
    expect(cmp!.candidateMean).toBeCloseTo(0.7);
    expect(cmp!.candidateVariance).toBeCloseTo(0);
  });

  it("rejects a candidate whose spread over repeats exceeds the variance bound, even with a better mean", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: runs(true, [0.7, 0.7, 0.7]) },
      candidate: { t1: r(true), t2: runs(true, [1, 0.4, 1]) }
    });
    expect(gate.regressed).toEqual(["t2"]);
    expect(gate.decision).toBe("reject");
    const [cmp] = gate.scoreComparisons!;
    expect(cmp!.candidateMean).toBeCloseTo(0.8);
    expect(cmp!.candidateVariance).toBeCloseTo(0.08);
    expect(gate.reasons.join(" ")).toContain("variance");
  });

  it("takes the tolerance and the variance bound from the gate input", () => {
    const tolerant = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: s(true, 0.9) },
      candidate: { t1: r(true), t2: s(true, 0.5) },
      scoreTolerance: 0.5
    });
    expect(tolerant.scoreTolerance).toBe(0.5);
    expect(tolerant.unchanged).toEqual(["t2"]);
    expect(tolerant.decision).toBe("promote");

    const loose = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: runs(true, [0.7, 0.7, 0.7]) },
      candidate: { t1: r(true), t2: runs(true, [1, 0.4, 1]) },
      maxScoreVariance: 0.1
    });
    expect(loose.maxScoreVariance).toBe(0.1);
    expect(loose.improved).toEqual(["t1"]);
    expect(loose.unchanged).toEqual(["t2"]);
    expect(loose.decision).toBe("promote");
  });

  it.each([
    { label: "NaN score", result: { passed: true, score: Number.NaN }, message: "score must be a finite number" },
    { label: "string score", result: { passed: true, score: "0.5" }, message: "score must be a finite number" },
    { label: "infinite score", result: { passed: true, score: Number.POSITIVE_INFINITY }, message: "score must be a finite number" },
    { label: "scores not an array", result: { passed: true, scores: 0.5 }, message: "scores must be an array of finite numbers" },
    { label: "scores with a string", result: { passed: true, scores: [0.5, "1"] }, message: "scores must be an array of finite numbers" }
  ])("refuses an invalid score ($label)", ({ result, message }) => {
    const run = () =>
      createOmegaAdaptationPromotionGate({
        baseline: { t1: r(false) },
        candidate: { t1: result as unknown as OmegaHoldoutResult }
      });
    expect(run).toThrow(TypeError);
    expect(run).toThrow(`candidate: task t1: ${message}`);
  });
});

describe("KI-83: pass/fail stays the floor of the score-aware comparison", () => {
  it("keeps pass to fail a regression whatever the scores say", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: { passed: true, score: 0.2 } },
      candidate: { t1: { passed: false, score: 0.9 } }
    });
    expect(gate.regressed).toEqual(["t1"]);
    expect(gate.decision).toBe("reject");
    expect(gate.scoreComparisons).toEqual([expect.objectContaining({ taskId: "t1", outcome: "regressed" })]);
  });

  it("counts a task scored on one side only as a regression by default, even when it went from fail to pass", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: { passed: false, score: 0.9 } },
      candidate: { t1: { passed: true } }
    });
    expect(gate.improved).toEqual([]);
    expect(gate.regressed).toEqual(["t1"]);
    expect(gate.decision).toBe("reject");
    expect(gate.oneSidedScoreTasks).toEqual(["t1"]);
    expect(gate).not.toHaveProperty("scoreComparisons");
    expect(gate).not.toHaveProperty("scoreTolerance");
  });

  it("keeps an unscored record and its fingerprint free of score fields", () => {
    const input = { baseline: { a: r(false), b: r(true) }, candidate: { a: r(true), b: r(true) }, at: "2026-06-02T00:00:00.000Z" };
    const gate = createOmegaAdaptationPromotionGate(input);
    expect(gate).not.toHaveProperty("scoreComparisons");
    expect(gate).not.toHaveProperty("maxScoreVariance");
    expect(gate.reasons).toEqual(["2 holdout tasks compared: 1 improved, 0 regressed, 1 unchanged (net 1)"]);
  });

  it("still rejects scored results with no task in common", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { a: { passed: true, score: 1 } },
      candidate: { b: { passed: true, score: 1 } },
      minNetImprovement: 0
    });
    expect(gate.comparedTasks).toBe(0);
    expect(gate.decision).toBe("reject");
    expect(gate).not.toHaveProperty("scoreComparisons");
  });

  it("uses the scores of repeated runs instead of a single score, and ignores an empty list", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: { passed: true, score: 0.1, scores: [0.9, 0.9] }, t2: { passed: true, score: 0.9, scores: [] } },
      candidate: { t1: { passed: true, scores: [0.9, 0.9] }, t2: { passed: true, score: 0.9 } }
    });
    expect(gate.unchanged).toEqual(["t1", "t2"]);
    expect(gate.scoreComparisons!.map((c) => [c.taskId, c.baselineRuns, c.baselineMean])).toEqual([
      ["t1", 2, 0.9],
      ["t2", 1, 0.9]
    ]);
  });
});

describe("a score on one side only is never dropped silently", () => {
  it("counts a task scored on the baseline only as a regression and names it", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: { passed: true, score: 0.9 } },
      candidate: { t1: r(true), t2: { passed: true } }
    });
    expect(gate.improved).toEqual(["t1"]);
    expect(gate.regressed).toEqual(["t2"]);
    expect(gate.decision).toBe("reject");
    expect(gate.oneSidedScoreTasks).toEqual(["t2"]);
    expect(gate.allowOneSidedScores).toBe(false);
    expect(gate.reasons).toContain("task t2: scored on the baseline only, so its score was not compared; counted as regressed");
  });

  it("counts a task scored on the candidate only as a regression", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: { passed: true } },
      candidate: { t1: r(true), t2: { passed: true, scores: [0.9, 0.9] } }
    });
    expect(gate.regressed).toEqual(["t2"]);
    expect(gate.decision).toBe("reject");
    expect(gate.reasons).toContain("task t2: scored on the candidate only, so its score was not compared; counted as regressed");
  });

  it("treats an empty scores list with no score as unscored", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: r(false), t2: { passed: true, score: 0.9 } },
      candidate: { t1: r(true), t2: { passed: true, scores: [] } }
    });
    expect(gate.regressed).toEqual(["t2"]);
    expect(gate.oneSidedScoreTasks).toEqual(["t2"]);
  });

  it("compares a one-sided task by pass or fail when allowOneSidedScores is set, and still records it", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t1: { passed: false, score: 0.9 }, t2: { passed: true, score: 0.8 } },
      candidate: { t1: { passed: true }, t2: { passed: true, score: 0.8 } },
      allowOneSidedScores: true
    });
    expect(gate.improved).toEqual(["t1"]);
    expect(gate.unchanged).toEqual(["t2"]);
    expect(gate.decision).toBe("promote");
    expect(gate.oneSidedScoreTasks).toEqual(["t1"]);
    expect(gate.allowOneSidedScores).toBe(true);
    expect(gate.reasons).toContain("task t1: scored on the baseline only, so its score was not compared; compared by pass or fail (allowOneSidedScores)");
    expect(gate.scoreComparisons!.map((c) => c.taskId)).toEqual(["t2"]);
  });

  it("changes the fingerprint when the opt-in changes the outcome", () => {
    const input = { baseline: { t1: { passed: false, score: 0.9 } }, candidate: { t1: { passed: true } }, at: "2026-06-02T00:00:00.000Z" };
    const strict = createOmegaAdaptationPromotionGate(input);
    const allowed = createOmegaAdaptationPromotionGate({ ...input, allowOneSidedScores: true });
    expect(strict.fingerprint).not.toBe(allowed.fingerprint);
  });
});

describe("variance needs repeated runs, and the default bound skips 0 or 1 scores", () => {
  it("does not assess the variance of a single candidate run", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: true, scores: [0.9, 0.9] } },
      candidate: { t0: r(true), t1: { passed: true, score: 0.9 } }
    });
    expect(gate.unchanged).toEqual(["t1"]);
    expect(gate.decision).toBe("promote");
    expect(gate.scoreComparisons).toEqual([expect.objectContaining({ taskId: "t1", candidateRuns: 1, varianceAssessed: false })]);
  });

  // One score per task, as omega learn loop and the self-learning loop record each held-out row.
  const oneRunPerTask = {
    baseline: { t0: { passed: false, score: 0.2 }, t1: { passed: true, score: 0.9 }, t2: { passed: true, score: 1 } },
    candidate: { t0: { passed: true, score: 0.9 }, t1: { passed: true, score: 0.9 }, t2: { passed: true, score: 1 } }
  };

  it("does not name single-run tasks in the reasons when no maxScoreVariance was set (one run per task)", () => {
    const gate = createOmegaAdaptationPromotionGate(oneRunPerTask);
    expect(gate.decision).toBe("promote");
    expect(gate.scoreComparisons!.map((c) => c.varianceAssessed)).toEqual([false, false, false]);
    expect(gate.reasons.join("\n")).not.toContain("variance not assessed");
  });

  it("names single-run tasks in the reasons when maxScoreVariance was set", () => {
    const gate = createOmegaAdaptationPromotionGate({ ...oneRunPerTask, maxScoreVariance: 0.05 });
    expect(gate.decision).toBe("promote");
    expect(gate.scoreComparisons!.map((c) => c.varianceAssessed)).toEqual([false, false, false]);
    expect(gate.reasons).toContain("variance not assessed on 3 task(s) with one candidate run: t0, t1, t2");
  });

  it("assesses the variance of two or more candidate runs", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: true, scores: [0.9, 0.9] } },
      candidate: { t0: r(true), t1: { passed: true, scores: [0.9, 0.92] } }
    });
    expect(gate.scoreComparisons).toEqual([expect.objectContaining({ taskId: "t1", candidateRuns: 2, varianceAssessed: true })]);
    expect(gate.reasons.join("\n")).not.toContain("variance not assessed");
  });

  it("does not reject runs scored 0 or 1 by the default variance bound", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: true, scores: [1, 0, 1, 1] } },
      candidate: { t0: r(true), t1: { passed: true, scores: [1, 1, 1, 0] } }
    });
    expect(gate.unchanged).toEqual(["t1"]);
    expect(gate.decision).toBe("promote");
    expect(gate.maxScoreVariance).toBe(0.05);
    expect(gate.scoreComparisons).toEqual([expect.objectContaining({ taskId: "t1", varianceAssessed: false })]);
    expect(gate.scoreComparisons![0]!.candidateVariance).toBeCloseTo(0.1875);
    expect(gate.reasons).toContain("variance not assessed on 1 task(s) scored only 0 or 1 (the default bound applies to other scores): t1");
  });

  it("still compares the mean of runs scored 0 or 1", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: true, scores: [1, 1, 1, 1] } },
      candidate: { t0: r(true), t1: { passed: true, scores: [1, 0, 1, 0] } }
    });
    expect(gate.regressed).toEqual(["t1"]);
    expect(gate.decision).toBe("reject");
  });

  it("applies an explicit maxScoreVariance to runs scored 0 or 1", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: true, scores: [1, 0, 1, 1] } },
      candidate: { t0: r(true), t1: { passed: true, scores: [1, 1, 1, 0] } },
      maxScoreVariance: 0.05
    });
    expect(gate.regressed).toEqual(["t1"]);
    expect(gate.decision).toBe("reject");
    expect(gate.scoreComparisons).toEqual([expect.objectContaining({ taskId: "t1", varianceAssessed: true, outcome: "regressed" })]);
  });
});

describe("scores are on 0..1", () => {
  it.each([
    { label: "score below 0", result: { passed: true, score: -0.1 }, reason: "task t1: candidate score is outside 0 to 1 (-0.1); the gate rejects" },
    { label: "score above 1", result: { passed: true, score: 1.5 }, reason: "task t1: candidate score is outside 0 to 1 (1.5); the gate rejects" },
    { label: "a run above 1", result: { passed: true, scores: [0.5, 2] }, reason: "task t1: candidate scores include a value outside 0 to 1 (2); the gate rejects" },
    { label: "a run below 0", result: { passed: true, scores: [-5, 0.5] }, reason: "task t1: candidate scores include a value outside 0 to 1 (-5); the gate rejects" }
  ])("rejects a score out of range with a reason naming the task and side ($label)", ({ result, reason }) => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: true, score: 0.5 } },
      candidate: { t0: r(true), t1: result as OmegaHoldoutResult },
      maxRegressions: 5,
      minNetImprovement: -5
    });
    expect(gate.decision).toBe("reject");
    expect(gate.invalidScoreTasks).toEqual(["t1"]);
    expect(gate.regressed).toEqual(["t1"]);
    expect(gate.improved).toEqual(["t0"]);
    expect(gate.scoreComparisons).toBeUndefined();
    expect(gate.reasons).toContain(reason);
  });

  it("accepts 0 and 1 themselves", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: false, score: 0 } },
      candidate: { t0: r(true), t1: { passed: false, scores: [1, 1] } }
    });
    expect(gate.unchanged).toEqual(["t1"]);
    expect(gate.decision).toBe("promote");
  });
});

describe("a score out of range rejects and leaves a record; a malformed score still throws", () => {
  it("rejects when the out-of-range task is on one side only", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false) },
      candidate: { t0: r(true), t9: { passed: true, score: 50 } }
    });
    expect(gate.decision).toBe("reject");
    expect(gate.improved).toEqual(["t0"]);
    expect(gate.regressed).toEqual([]);
    expect(gate.unmatched).toEqual(["t9"]);
    expect(gate.invalidScoreTasks).toEqual(["t9"]);
    expect(gate.reasons).toContain("task t9: candidate score is outside 0 to 1 (50); the gate rejects");
  });

  it("names each side, in task order whatever the key order, with the same fingerprint", () => {
    const at = "2026-06-02T00:00:00.000Z";
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t2: { passed: true, score: 7 }, t1: { passed: true, score: -1 }, t0: r(false) },
      candidate: { t1: { passed: true, scores: [0.5, 3, 4] }, t2: r(true), t0: r(true) },
      at
    });
    const reordered = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: true, score: -1 }, t2: { passed: true, score: 7 } },
      candidate: { t0: r(true), t2: r(true), t1: { passed: true, scores: [0.5, 3, 4] } },
      at
    });
    expect(gate.decision).toBe("reject");
    expect(gate.invalidScoreTasks).toEqual(["t1", "t2"]);
    expect(gate.regressed).toEqual(["t1", "t2"]);
    expect(gate.oneSidedScoreTasks).toBeUndefined();
    expect(gate.reasons.filter((reason) => reason.includes("outside 0 to 1"))).toEqual([
      "task t1: baseline score is outside 0 to 1 (-1); the gate rejects",
      "task t1: candidate scores include a value outside 0 to 1 (3, 4); the gate rejects",
      "task t2: baseline score is outside 0 to 1 (7); the gate rejects"
    ]);
    expect(reordered.fingerprint).toBe(gate.fingerprint);
  });

  it("still throws on a malformed score even when another task is out of range", () => {
    const run = () =>
      createOmegaAdaptationPromotionGate({
        baseline: { t1: { passed: true, score: 0.5 }, t2: { passed: true, score: 0.5 } },
        candidate: { t1: { passed: true, score: 2 }, t2: { passed: true, score: Number.NaN } }
      });
    expect(run).toThrow(TypeError);
    expect(run).toThrow("candidate: task t2: score must be a finite number");
  });

  it("keeps a record without an out-of-range score free of invalidScoreTasks", () => {
    const gate = createOmegaAdaptationPromotionGate({
      baseline: { t0: r(false), t1: { passed: true, score: 0.5 } },
      candidate: { t0: r(true), t1: { passed: true, score: 0.5 } }
    });
    expect(gate.decision).toBe("promote");
    expect("invalidScoreTasks" in gate).toBe(false);
  });
});
