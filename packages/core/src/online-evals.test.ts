import { describe, expect, it } from "vitest";
import {
  createAgentOnlineEvalObservationFromDurableRun,
  createAgentOnlineEvalObservationsFromEvalSuiteResult,
  createAgentReleaseRecord,
  createAgentReleaseScorecard,
  evaluateAgentReleaseOnlineEvalWindow,
  formatAgentReleaseOnlineEvalWindow,
  formatAgentReleaseOnlineEvalWorkerRun,
  InMemoryAgentReleaseOnlineEvalWorkerRunStore,
  InMemoryAgentReleaseRegistry,
  runAgentReleaseOnlineEvalWorkerCycle,
  summarizeAgentReleaseOnlineEvalWorkerRun,
  summarizeAgentReleaseOnlineEvalWindow,
  type AgentOnlineEvalObservation,
  type AgentSpec,
  type DurableRunRecord,
  type EvalSuiteResult
} from "./index.js";

const agent: AgentSpec = {
  id: "online-eval-agent",
  name: "Online Eval Agent",
  instructions: "Answer release smoke prompts.",
  model: "echo"
};

describe("release online evals", () => {
  it("scores release-pinned durable run observations", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "staging",
      label: "online-eval-release"
    }, { createdAt: "2026-05-25T00:00:00.000Z" });
    const success = createAgentOnlineEvalObservationFromDurableRun(durableRun(release.id, release.fingerprint, "succeeded"));
    const failed = createAgentOnlineEvalObservationFromDurableRun(durableRun(release.id, release.fingerprint, "failed"));

    expect(success).toMatchObject({
      source: "durable_run",
      releaseId: release.id,
      agentId: agent.id,
      passed: true,
      score: 1
    });

    const window = evaluateAgentReleaseOnlineEvalWindow(release, [success, failed].filter(Boolean) as AgentOnlineEvalObservation[], {
      id: "production-online-eval",
      minObservations: 2,
      minPassRate: 0.75,
      minAverageScore: 0.75
    }, { evaluatedAt: "2026-05-25T00:02:00.000Z" });

    expect(window).toMatchObject({
      releaseId: release.id,
      policyId: "production-online-eval",
      status: "failed",
      totalObservations: 2,
      evaluatedObservations: 2,
      passedObservations: 1,
      failedObservations: 1,
      passRate: 0.5,
      averageScore: 0.5
    });
    expect(window.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "pass_rate", status: "failed" })
    ]));
    expect(summarizeAgentReleaseOnlineEvalWindow(window)).toMatchObject({
      status: "failed",
      passedObservations: 1,
      failedObservations: 1
    });

    const taggedSuccess = createAgentOnlineEvalObservationFromDurableRun(durableRun(release.id, release.fingerprint, "succeeded"), {
      tags: ["handoff", "release-smoke"]
    });
    const taggedWindow = evaluateAgentReleaseOnlineEvalWindow(release, [taggedSuccess, failed].filter(Boolean) as AgentOnlineEvalObservation[], {
      minObservations: 1,
      minPassRate: 1,
      minAverageScore: 1,
      requiredTags: ["handoff"]
    }, { evaluatedAt: "2026-05-25T00:02:00.000Z" });
    expect(taggedWindow).toMatchObject({
      status: "passed",
      totalObservations: 1,
      evaluatedObservations: 1,
      passedObservations: 1
    });
    expect(taggedWindow.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "required_tags", status: "passed" })
    ]));
  });

  it("attaches online eval windows to release evidence and scorecards", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "staging",
      label: "online-eval-release"
    }, { createdAt: "2026-05-25T00:00:00.000Z" });
    const observations = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, evalResult, {
      observedAt: "2026-05-25T00:03:00.000Z"
    });
    const window = evaluateAgentReleaseOnlineEvalWindow(release, observations, {
      minObservations: 1,
      minPassRate: 1,
      minAverageScore: 1
    }, { evaluatedAt: "2026-05-25T00:04:00.000Z" });
    const releasedWithOnlineEval = createAgentReleaseRecord({
      agent,
      environment: "staging",
      onlineEvalWindows: [window]
    }, { createdAt: "2026-05-25T00:05:00.000Z" });
    const scorecard = createAgentReleaseScorecard(releasedWithOnlineEval, { generatedAt: "2026-05-25T00:06:00.000Z" });

    expect(releasedWithOnlineEval.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "online_eval_window",
        status: "passed",
        passed: true,
        score: 1
      })
    ]));
    expect(scorecard.evals).toMatchObject({
      suites: 1,
      onlineWindows: 1,
      onlinePassed: 1,
      failed: 0
    });
  });

  it("runs scheduled online evals as promotion gates", async () => {
    const releases = new InMemoryAgentReleaseRegistry();
    const release = await releases.createRelease({
      agent,
      environment: "staging",
      policy: {
        id: "online-auto-promotion",
        requireContract: false,
        requireEvalPass: true,
        allowWarnings: true
      }
    });
    expect(release.status).toBe("review_required");

    const observation = createAgentOnlineEvalObservationFromDurableRun(
      durableRun(release.id, release.fingerprint, "succeeded"),
      { tags: ["release-smoke"] }
    );
    const runStore = new InMemoryAgentReleaseOnlineEvalWorkerRunStore();
    const workerRun = await runAgentReleaseOnlineEvalWorkerCycle({
      schedule: {
        id: "staging-online-eval",
        intervalMs: 60_000,
        statuses: ["review_required", "ready"],
        policy: {
          id: "staging-online-eval-policy",
          minObservations: 1,
          minPassRate: 1,
          minAverageScore: 1,
          requiredTags: ["release-smoke"]
        },
        promotionGate: {
          id: "online-gate",
          mode: "auto_promote",
          targetEnvironment: "production",
          promotedBy: "release-bot",
          reason: "scheduled online eval passed"
        }
      },
      releases: [release],
      observations: [observation].filter((item): item is AgentOnlineEvalObservation => item !== undefined),
      releaseStore: releases,
      runStore,
      now: "2026-05-25T00:10:00.000Z"
    });

    expect(workerRun).toMatchObject({
      scheduleId: "staging-online-eval",
      status: "promoted",
      windows: [expect.objectContaining({ releaseId: release.id, status: "passed" })],
      promotionDecisions: [expect.objectContaining({ status: "promoted" })]
    });
    expect(summarizeAgentReleaseOnlineEvalWorkerRun(workerRun)).toMatchObject({
      status: "promoted",
      summary: expect.objectContaining({ windows: 1, promoted: 1, blockedPromotions: 0 })
    });
    expect(formatAgentReleaseOnlineEvalWorkerRun(workerRun)).toContain("promoted");
    await expect(runStore.listRuns({ scheduleId: "staging-online-eval" })).resolves.toHaveLength(1);

    const attached = await releases.getRelease(release.id);
    expect(attached).toMatchObject({
      status: "ready",
      evidence: expect.arrayContaining([
        expect.objectContaining({ kind: "online_eval_window", status: "passed", passed: true })
      ]),
      gates: expect.arrayContaining([
        expect.objectContaining({ kind: "eval", status: "passed" })
      ])
    });
    const promoted = (await releases.listReleases({ status: "promoted" }))[0];
    expect(promoted).toMatchObject({
      environment: "production",
      metadata: expect.objectContaining({
        onlineEvalWorkerScheduleId: "staging-online-eval",
        onlineEvalWindowId: workerRun.windows[0]!.id
      })
    });

    const notDue = await runAgentReleaseOnlineEvalWorkerCycle({
      schedule: {
        id: "staging-online-eval",
        intervalMs: 60_000
      },
      releases: [attached!],
      observations: [],
      runStore,
      now: "2026-05-25T00:10:30.000Z"
    });
    expect(notDue).toMatchObject({ status: "skipped", due: expect.objectContaining({ due: false }) });
  });
});

function durableRun(
  releaseId: string,
  releaseFingerprint: string,
  status: "succeeded" | "failed" | "cancelled"
): DurableRunRecord {
  return {
    id: `durable_${status}`,
    agent,
    input: { input: "release smoke" },
    status,
    sessionId: `session_${status}`,
    traceId: `trace_${status}`,
    createdAt: "2026-05-25T00:00:00.000Z",
    updatedAt: "2026-05-25T00:01:00.000Z",
    startedAt: "2026-05-25T00:00:10.000Z",
    endedAt: "2026-05-25T00:01:00.000Z",
    checkpoints: [],
    ...(status === "succeeded"
      ? { output: { id: `run_${status}`, agentId: agent.id, sessionId: `session_${status}`, content: "ok", messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: `trace_${status}` } }
      : { error: "release smoke failed" }),
    metadata: {
      source: "release_invocation",
      releaseId,
      releaseFingerprint,
      releaseEnvironment: "staging"
    }
  };
}

const evalResult: EvalSuiteResult = {
  id: "release_online_eval_suite",
  passed: true,
  score: 1,
  passedCases: 1,
  failedCases: 0,
  caseResults: [
    {
      id: "case_1",
      input: "release smoke",
      passed: true,
      score: 1,
      runId: "run_case_1",
      traceId: "trace_case_1",
      output: { id: "run_case_1", agentId: agent.id, sessionId: "session_case_1", content: "ok", messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace_case_1" },
      judgeSpecs: [],
      judgeResults: [],
      traceEvents: []
    }
  ]
};

describe("online eval window summary names the unmet threshold (F-111)", () => {
  const release = createAgentReleaseRecord({ agent, environment: "staging", label: "online-eval-summary" }, { createdAt: "2026-05-25T00:00:00.000Z" });
  const passing = (): AgentOnlineEvalObservation =>
    createAgentOnlineEvalObservationFromDurableRun(durableRun(release.id, release.fingerprint, "succeeded"))!;
  const failing = (): AgentOnlineEvalObservation =>
    createAgentOnlineEvalObservationFromDurableRun(durableRun(release.id, release.fingerprint, "failed"))!;

  it("minObservations 5 with 2 passing: the failed summary says 5 were required and 2 found", () => {
    const window = evaluateAgentReleaseOnlineEvalWindow(release, [passing(), passing()], { minObservations: 5 }, {
      evaluatedAt: "2026-05-25T00:02:00.000Z"
    });

    expect(window.status).toBe("failed");
    expect(window.passedObservations).toBe(2);
    expect(window.summary).toBe(
      "Online eval failed: 2/2 observation(s) passed, 0 failed. Unmet: at least 5 eligible observation(s) required, 2 found."
    );
    expect(formatAgentReleaseOnlineEvalWindow(window)).toContain("at least 5 eligible observation(s) required, 2 found");
  });

  it("names every violated threshold, with the observed value beside it", () => {
    const window = evaluateAgentReleaseOnlineEvalWindow(release, [passing(), failing()], {
      minObservations: 3,
      minPassRate: 0.95,
      minAverageScore: 0.8
    }, { evaluatedAt: "2026-05-25T00:02:00.000Z" });

    expect(window.status).toBe("failed");
    expect(window.summary).toContain("at least 3 eligible observation(s) required, 2 found");
    expect(window.summary).toContain("pass rate 0.50 below minimum 0.95");
    expect(window.summary).toContain("average score 0.50 below minimum 0.80");
  });

  it("a passing window's summary is unchanged", () => {
    const window = evaluateAgentReleaseOnlineEvalWindow(release, [passing(), passing()], { minObservations: 2 }, {
      evaluatedAt: "2026-05-25T00:02:00.000Z"
    });
    expect(window.status).toBe("passed");
    expect(window.summary).toBe("Online eval passed: 2/2 observation(s) passed, 0 failed.");
  });
});
