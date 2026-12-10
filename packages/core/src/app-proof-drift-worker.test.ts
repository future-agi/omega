import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAppProofBundleDriftWorkerRunStore,
  InMemoryAppProofBundleDriftAlertDispatchStore,
  InMemoryAppProofBundleDriftWorkerRunStore,
  InMemoryEvalRegistry,
  appProofBundleDriftWorkerDueState,
  formatAppProofBundleDriftWorkerRun,
  runAppProofBundleDriftWorkerCycle,
  summarizeAppProofBundleDriftWorkerRun,
  type OmegaAppProofReleaseEvidence
} from "./index.js";

describe("app proof drift worker", () => {
  it("records scheduled proof drift cycles with alert delivery and dispatch evidence", async () => {
    const registry = new InMemoryEvalRegistry();
    const baseline = await registry.saveAppProofBundle({
      bundleId: "worker-proof-bundle",
      agentId: "proof-worker-agent",
      workflowId: "proof-worker-flow",
      releaseId: "release-proof-worker",
      tags: ["release", "proof"],
      evidence: proofEvidence("baseline", true, false, 1)
    });
    const candidate = await registry.saveAppProofBundle({
      bundleId: "worker-proof-bundle",
      agentId: "proof-worker-agent",
      workflowId: "proof-worker-flow",
      releaseId: "release-proof-worker",
      tags: ["release", "proof"],
      evidence: proofEvidence("regressed", false, true, 0.25)
    });
    const runStore = new InMemoryAppProofBundleDriftWorkerRunStore();
    const dispatchStore = new InMemoryAppProofBundleDriftAlertDispatchStore();
    const schedule = {
      id: "proof-drift-worker",
      intervalMs: 60_000,
      agentId: "proof-worker-agent",
      historyLimit: 10,
      cadence: "hourly" as const,
      minSeverity: "warning" as const,
      sinks: [{ id: "console", kind: "console" as const }],
      dispatchAlerts: true,
      retryLimit: 1,
      retryBackoffMs: 5_000
    };

    const workerRun = await runAppProofBundleDriftWorkerCycle({
      schedule,
      records: await registry.listAppProofBundles({ bundleId: "worker-proof-bundle" }),
      now: "2026-05-25T00:00:00.000Z",
      runStore,
      dispatchStore
    });

    expect(workerRun).toMatchObject({
      scheduleId: "proof-drift-worker",
      status: "attention_required",
      attempt: 1,
      nextRunAt: "2026-05-25T00:01:00.000Z",
      history: expect.objectContaining({
        entries: [
          expect.objectContaining({ recordId: baseline.id }),
          expect.objectContaining({ recordId: candidate.id, comparison: expect.objectContaining({ status: "regressed" }) })
        ],
        alerts: expect.arrayContaining([
          expect.objectContaining({ kind: "pass_regression", severity: "critical", candidateRecordId: candidate.id }),
          expect.objectContaining({ kind: "score_regression", severity: "warning", candidateRecordId: candidate.id })
        ])
      }),
      deliveryPlan: expect.objectContaining({
        deliveries: expect.arrayContaining([
          expect.objectContaining({ sinkKind: "console", alertKind: "pass_regression", candidateRecordId: candidate.id })
        ])
      }),
      dispatchResult: expect.objectContaining({
        dryRun: true,
        records: expect.arrayContaining([
          expect.objectContaining({ status: "dry_run", bundleId: "worker-proof-bundle", candidateRecordId: candidate.id })
        ])
      })
    });
    expect(summarizeAppProofBundleDriftWorkerRun(workerRun)).toMatchObject({
      status: "attention_required",
      summary: expect.objectContaining({
        records: 2,
        compared: 1,
        alerts: expect.any(Number),
        dryRunDispatches: expect.any(Number)
      })
    });
    expect(formatAppProofBundleDriftWorkerRun(workerRun)).toContain("Omega app proof drift worker");
    await expect(runStore.listRuns({ scheduleId: schedule.id })).resolves.toHaveLength(1);
    await expect(dispatchStore.listDispatches({ status: "dry_run" })).resolves.toHaveLength(1);

    expect(appProofBundleDriftWorkerDueState(schedule, [workerRun], "2026-05-25T00:00:30.000Z")).toMatchObject({
      due: false,
      reason: "not_due",
      lastRunId: workerRun.id
    });

    const dir = await mkdtemp(path.join(tmpdir(), "omega-proof-drift-worker-"));
    const fileStore = new FileAppProofBundleDriftWorkerRunStore(path.join(dir, "runs.json"));
    await fileStore.recordRun(workerRun);
    await expect(new FileAppProofBundleDriftWorkerRunStore(path.join(dir, "runs.json")).listRuns({ scheduleId: schedule.id })).resolves.toEqual([
      expect.objectContaining({ id: workerRun.id, status: "attention_required" })
    ]);
  });
});

function proofEvidence(id: string, passed: boolean, stoppedEarly: boolean, score: number): OmegaAppProofReleaseEvidence {
  const passedCount = passed ? 1 : 0;
  const failedCount = passed ? 0 : 1;
  return {
    proof: {
      id: `proof_${id}`,
      kind: "omega_app_proof",
      passed,
      stoppedEarly,
      summary: {
        requestedEvalSuites: 1,
        requestedWorkflowEvalSuites: 1,
        requestedSimulations: 1,
        evalSuites: 1,
        passedEvalSuites: passedCount,
        failedEvalSuites: failedCount,
        evalCases: passedCount,
        passedEvalCases: passedCount,
        failedEvalCases: failedCount,
        workflowEvalSuites: 1,
        passedWorkflowEvalSuites: passedCount,
        failedWorkflowEvalSuites: failedCount,
        workflowEvalCases: passedCount,
        passedWorkflowEvalCases: passedCount,
        failedWorkflowEvalCases: failedCount,
        simulations: 1,
        passedSimulations: passedCount,
        failedSimulations: failedCount,
        simulationTurns: passedCount,
        passedSimulationTurns: passedCount,
        failedSimulationTurns: failedCount
      },
      evalResults: [{
        id: `eval_${id}`,
        passed,
        score,
        passedCases: passedCount,
        failedCases: failedCount,
        runIds: [`run_${id}`],
        traceIds: [`trace_${id}`]
      }],
      workflowEvalResults: [{
        id: `workflow_eval_${id}`,
        workflowId: `workflow_${id}`,
        passed,
        score,
        passedCases: passedCount,
        failedCases: failedCount,
        workflowRunIds: [`workflow_run_${id}`],
        traceIds: [`workflow_trace_${id}`]
      }],
      simulationResults: [{
        id: `sim_${id}`,
        passed,
        score,
        sessionId: `session_${id}`,
        passedTurns: passedCount,
        failedTurns: failedCount,
        runIds: [`sim_run_${id}`],
        traceIds: [`sim_trace_${id}`]
      }]
    },
    artifact: {
      id: `app_proof_${id}`,
      kind: "custom",
      uri: `omega://app-proofs/proof_${id}.json`,
      fingerprint: `fnv1a64:${id}`,
      metadata: { proofKind: "app" }
    },
    evalResults: [{
      id: `eval_${id}`,
      name: `Eval ${id}`,
      passed,
      score,
      passedCases: passedCount,
      failedCases: failedCount,
      caseResults: []
    }],
    workflowEvalResults: [{
      id: `workflow_eval_${id}`,
      workflowId: `workflow_${id}`,
      passed,
      score,
      passedCases: passedCount,
      failedCases: failedCount,
      caseResults: []
    }],
    simulationResults: [{
      id: `sim_${id}`,
      name: `Simulation ${id}`,
      passed,
      score,
      sessionId: `session_${id}`,
      passedTurns: passedCount,
      failedTurns: failedCount,
      turnResults: []
    }]
  };
}
