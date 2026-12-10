import { describe, expect, it } from "vitest";
import { OMEGA_AGENT_TASK_PROTOCOL } from "@omega/core/harness-os-managed-agents";
import type {
  ApprovalRecord,
  ManagedTaskRecord,
  ManagedTaskStatus,
  TaskStepResult
} from "@omega/core/harness-os-managed-agents";
import type { ModelGradedEvaluatorScorer } from "@omega/core";
import { WORK_TASK_RECORD_VERSION, type WorkCategory, type WorkTaskRecord } from "./types.js";
import {
  approvalBurden,
  costPerTask,
  extractRegressions,
  reliabilityPassHatK,
  timeToCompletion
} from "./metrics.js";
import { evaluateArtifactQuality, structuralDeliverableScorer } from "./artifact-quality.js";
import { runWorkAgentEvalSuite } from "./scorecard.js";

// --- fixture builders (kept in-test; the eval package ships no fixture module) ---------------------

function step(index: number, status: "passed" | "failed", opts: { durationMs?: number } = {}): TaskStepResult {
  return {
    index,
    command: ["node", "-e", "0"],
    status,
    exitCode: status === "passed" ? 0 : 1,
    durationMs: opts.durationMs ?? 1000,
    artifactRefs: [],
    memoryEventIds: [],
    spend: { costUsd: 0, tokens: 0 }
  };
}

interface RecOpts {
  readonly taskSpecId?: string;
  readonly category?: WorkCategory;
  readonly trialIndex?: number;
  readonly status?: ManagedTaskStatus;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly steps?: readonly TaskStepResult[];
  readonly approvals?: readonly { readonly index: number; readonly status: "approved" | "denied" }[];
  readonly pendingApproval?: boolean;
  readonly spend?: { readonly costUsd: number; readonly tokens: number };
  readonly result?: { readonly status: "completed" | "failed" | "denied"; readonly failureReason?: string; readonly failureCode?: string };
  readonly expectedDeliverable?: string;
  readonly actualDeliverable?: string;
  readonly id?: string;
}

function rec(o: RecOpts = {}): WorkTaskRecord {
  const status: ManagedTaskStatus = o.status ?? "completed";
  const steps = o.steps ?? [];
  const spend = o.spend ?? { costUsd: 0, tokens: 0 };
  const approvals: ApprovalRecord[] = (o.approvals ?? []).map((a, i) => ({
    id: `ap-${i}`,
    stepIndex: a.index,
    status: a.status,
    decidedAt: "2026-07-03T00:00:05.000Z"
  }));
  const task: ManagedTaskRecord = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: o.id ?? `task-${o.taskSpecId ?? "spec-1"}-${o.trialIndex ?? 0}`,
    agentId: "agent-1",
    title: "fixture task",
    status,
    input: { kind: "command-plan", steps: [] },
    cursor: 0,
    approvedStepIndexes: [],
    stepResults: steps,
    approvals,
    spend,
    createdAt: o.createdAt ?? "2026-07-03T00:00:00.000Z",
    updatedAt: o.updatedAt ?? "2026-07-03T00:00:10.000Z",
    ...(o.pendingApproval
      ? {
          pendingApproval: {
            id: "pa-1",
            taskId: "t",
            agentId: "agent-1",
            stepIndex: 0,
            command: ["node"],
            reason: "risky",
            requestedAt: "2026-07-03T00:00:03.000Z",
            approvers: []
          }
        }
      : {}),
    ...(o.result
      ? {
          result: {
            status: o.result.status,
            stepResults: steps,
            receiptIds: [],
            artifactRefs: [],
            memoryEventIds: [],
            spend,
            ...(o.result.failureReason !== undefined ? { failureReason: o.result.failureReason } : {}),
            ...(o.result.failureCode !== undefined ? { failureCode: o.result.failureCode } : {})
          }
        }
      : {})
  };
  return {
    version: WORK_TASK_RECORD_VERSION,
    taskSpecId: o.taskSpecId ?? "spec-1",
    category: o.category ?? "code",
    trialIndex: o.trialIndex ?? 0,
    task,
    ...(o.expectedDeliverable !== undefined ? { expectedDeliverable: o.expectedDeliverable } : {}),
    ...(o.actualDeliverable !== undefined ? { actualDeliverable: o.actualDeliverable } : {})
  };
}

// --- metric tests over hand-verified fixtures -----------------------------------------------------

describe("timeToCompletion", () => {
  it("summarizes wall-clock over completed tasks from the real record timestamps", () => {
    const records = [
      rec({ status: "completed", createdAt: "2026-07-03T00:00:00.000Z", updatedAt: "2026-07-03T00:00:10.000Z" }),
      rec({ status: "completed", createdAt: "2026-07-03T00:00:00.000Z", updatedAt: "2026-07-03T00:00:20.000Z" }),
      rec({ status: "failed", createdAt: "2026-07-03T00:00:00.000Z", updatedAt: "2026-07-03T00:00:30.000Z" }) // excluded
    ];
    const result = timeToCompletion(records);
    expect(result).not.toBeNull();
    expect(result!.completedTasks).toBe(2);
    expect(result!.seconds.min).toBe(10);
    expect(result!.seconds.max).toBe(20);
    expect(result!.seconds.mean).toBe(15);
    expect(result!.seconds.median).toBe(15);
    expect(result!.seconds.total).toBe(30);
  });

  it("is null when no task completed", () => {
    expect(timeToCompletion([rec({ status: "failed" })])).toBeNull();
    expect(timeToCompletion([])).toBeNull();
  });
});

describe("approvalBurden", () => {
  it("counts approvals requested/granted per task and per category (pending counts as requested)", () => {
    const records = [
      rec({ category: "code", approvals: [{ index: 0, status: "approved" }, { index: 1, status: "denied" }] }),
      rec({ category: "code", approvals: [{ index: 0, status: "approved" }] }),
      rec({ category: "research", pendingApproval: true })
    ];
    const result = approvalBurden(records)!;
    expect(result.tasks).toBe(3);
    expect(result.approvalsRequested).toBe(4); // 2 + 1 + 1(pending)
    expect(result.approvalsGranted).toBe(2);
    expect(result.approvalsDenied).toBe(1);
    expect(result.requestedPerTaskMean).toBeCloseTo(4 / 3, 6);
    expect(result.requestedPerTaskMedian).toBe(1);
    expect(result.byCategory.code).toEqual({ tasks: 2, approvalsRequested: 3, approvalsGranted: 2, requestedPerTask: 1.5 });
    expect(result.byCategory.research).toEqual({ tasks: 1, approvalsRequested: 1, approvalsGranted: 0, requestedPerTask: 1 });
  });

  it("is null with no records", () => {
    expect(approvalBurden([])).toBeNull();
  });
});

describe("costPerTask", () => {
  it("summarizes cost and token distributions from the real spend", () => {
    const records = [
      rec({ spend: { costUsd: 0.1, tokens: 100 } }),
      rec({ spend: { costUsd: 0.2, tokens: 200 } }),
      rec({ spend: { costUsd: 0.3, tokens: 300 } })
    ];
    const result = costPerTask(records)!;
    expect(result.tasks).toBe(3);
    expect(result.costUsd.mean).toBeCloseTo(0.2, 6);
    expect(result.costUsd.median).toBeCloseTo(0.2, 6);
    expect(result.costUsd.total).toBeCloseTo(0.6, 6);
    expect(result.tokens.mean).toBe(200);
    expect(result.tokens.max).toBe(300);
  });
});

describe("reliabilityPassHatK", () => {
  it("computes pass^k over trial groups — 2/3 trials passing is NOT all-pass", () => {
    // One spec, 3 trials, 2 completed: pass^2 = C(2,2)/C(3,2) = 1/3 (< 1); pass^1 = 2/3.
    const records = [
      rec({ taskSpecId: "solo", trialIndex: 0, status: "completed" }),
      rec({ taskSpecId: "solo", trialIndex: 1, status: "completed" }),
      rec({ taskSpecId: "solo", trialIndex: 2, status: "failed" })
    ];
    const result = reliabilityPassHatK(records)!;
    expect(result.taskSpecs).toBe(1);
    expect(result.trials).toBe(3);
    expect(result.specsWithAnyPass).toBe(1);
    expect(result.passHatK["1"]).toBeCloseTo(2 / 3, 6);
    expect(result.passHatK["2"]).toBeCloseTo(1 / 3, 6);
    expect(result.passHatK["2"]).toBeLessThan(1); // not all-pass
  });

  it("averages pass^k across specs and omits a k with no group large enough", () => {
    const records = [
      // spec a: 2 trials, both completed -> pass^2 = 1
      rec({ taskSpecId: "a", trialIndex: 0, status: "completed" }),
      rec({ taskSpecId: "a", trialIndex: 1, status: "completed" }),
      // spec b: 1 trial, completed -> only contributes to k=1
      rec({ taskSpecId: "b", trialIndex: 0, status: "completed" })
    ];
    const result = reliabilityPassHatK(records)!;
    expect(result.taskSpecs).toBe(2);
    // minTrials = 1 -> the grid is just k=1 (no group has >=2 for the average? spec a does, but the
    // grid is derived from the SMALLEST group). pass^2 is therefore not reported.
    expect(result.passHatK["2"]).toBeUndefined();
    expect(result.passHatK["1"]).toBeCloseTo(1, 6);
  });

  it("is null with no records", () => {
    expect(reliabilityPassHatK([])).toBeNull();
  });
});

describe("extractRegressions", () => {
  it("turns failed/denied tasks into a regression fixture list, with the failed step indexes", () => {
    const records = [
      rec({
        taskSpecId: "s1",
        id: "task-fail",
        status: "failed",
        steps: [step(0, "passed"), step(1, "failed")],
        result: { status: "failed", failureReason: "boom", failureCode: "E_BOOM" }
      }),
      rec({ taskSpecId: "s2", id: "task-denied", status: "denied" }),
      rec({ taskSpecId: "s3", id: "task-ok", status: "completed" }) // not a regression
    ];
    const regressions = extractRegressions(records);
    expect(regressions).toHaveLength(2);
    expect(regressions[0]).toEqual({
      taskSpecId: "s1",
      category: "code",
      taskId: "task-fail",
      status: "failed",
      failureReason: "boom",
      failureCode: "E_BOOM",
      failedStepIndexes: [1]
    });
    expect(regressions[1]!.taskId).toBe("task-denied");
    expect(regressions[1]!.failedStepIndexes).toEqual([]);
  });
});

// --- artifact-quality axis (injectable seam, modelless default) -----------------------------------

describe("evaluateArtifactQuality", () => {
  it("scores gradable records with the deterministic structural default and nulls the rest", async () => {
    const records = [
      rec({ taskSpecId: "s", trialIndex: 0, expectedDeliverable: "the quick brown fox", actualDeliverable: "the quick brown fox" }),
      rec({ taskSpecId: "s", trialIndex: 1, expectedDeliverable: "alpha beta", actualDeliverable: "gamma delta" }),
      rec({ taskSpecId: "s", trialIndex: 2, expectedDeliverable: "a b c d", actualDeliverable: "a b" }),
      rec({ taskSpecId: "s", trialIndex: 3 }) // no deliverable pair -> null
    ];
    const result = await evaluateArtifactQuality(records);
    expect(result.scored).toBe(3);
    expect(result.ungradable).toBe(1);
    expect(result.meanScore).toBeCloseTo((1 + 0 + 0.5) / 3, 6);
    expect(result.perTask[0]!.score).toBe(1);
    expect(result.perTask[1]!.score).toBe(0);
    expect(result.perTask[2]!.score).toBeCloseTo(0.5, 6);
    expect(result.perTask[3]!.score).toBeNull();
  });

  it("accepts an injected (e.g. model-backed) scorer through the same interface", async () => {
    const constantScorer: ModelGradedEvaluatorScorer = () => 0.42;
    const records = [rec({ expectedDeliverable: "x", actualDeliverable: "y" })];
    const result = await evaluateArtifactQuality(records, constantScorer);
    expect(result.meanScore).toBeCloseTo(0.42, 6);
  });

  it("structural scorer: two empty deliverables score 1, one empty scores 0", async () => {
    expect(await structuralDeliverableScorer("", "")).toBe(1);
    expect(await structuralDeliverableScorer("something", "")).toBe(0);
  });
});

// --- suite runner / scorecard ---------------------------------------------------------------------

describe("runWorkAgentEvalSuite", () => {
  it("assembles a versioned scorecard with per-metric results and a regression list (modelless)", async () => {
    const records = [
      rec({ taskSpecId: "s1", trialIndex: 0, status: "completed", spend: { costUsd: 0.1, tokens: 100 }, approvals: [{ index: 0, status: "approved" }], expectedDeliverable: "a b", actualDeliverable: "a b" }),
      rec({ taskSpecId: "s1", trialIndex: 1, status: "failed", steps: [step(0, "failed")], result: { status: "failed", failureReason: "x" } }),
      rec({ taskSpecId: "s2", trialIndex: 0, status: "completed", spend: { costUsd: 0.3, tokens: 300 } })
    ];
    const scorecard = await runWorkAgentEvalSuite(records);
    expect(scorecard.version).toBe("omega-work-agent-eval/v1");
    expect(scorecard.records).toBe(3);
    expect(scorecard.taskSpecs).toBe(2);
    expect(scorecard.timeToCompletion).not.toBeNull();
    expect(scorecard.approvalBurden!.approvalsRequested).toBe(1);
    expect(scorecard.costPerTask!.tasks).toBe(3);
    expect(scorecard.reliability!.taskSpecs).toBe(2);
    expect(scorecard.artifactQuality!.scored).toBe(1);
    expect(scorecard.regressions).toHaveLength(1);
    expect(scorecard.regressions[0]!.taskSpecId).toBe("s1");
  });

  it("returns honest nulls for every metric when there are no records", async () => {
    const scorecard = await runWorkAgentEvalSuite([]);
    expect(scorecard.records).toBe(0);
    expect(scorecard.taskSpecs).toBe(0);
    expect(scorecard.timeToCompletion).toBeNull();
    expect(scorecard.approvalBurden).toBeNull();
    expect(scorecard.costPerTask).toBeNull();
    expect(scorecard.reliability).toBeNull();
    expect(scorecard.artifactQuality).toBeNull();
    expect(scorecard.regressions).toEqual([]);
  });
});
