import fs from "node:fs";
import { appendFile, copyFile, mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTerminalBenchOfficialRunManifest } from "./official-adapter.js";
import { createTerminalBenchOfficialRunExecutionReceipt } from "./official-run-receipt.js";
import {
  createTerminalBenchOfficialCampaignExactParityProof,
  createTerminalBenchOfficialCampaignPlan,
  expandTerminalBenchOfficialCampaignTrial,
  type TerminalBenchOfficialCampaignExpandedTrial,
  type TerminalBenchOfficialCampaignPlan
} from "./official-campaign-plan.js";
import {
  createTerminalBenchOfficialCampaignReceipt,
  createTerminalBenchOfficialCampaignTrialReceipt
} from "./official-campaign-receipt.js";
import {
  FileTerminalBenchOfficialCampaignStateStore,
  InMemoryTerminalBenchOfficialCampaignStateStore,
  runTerminalBenchOfficialCampaign,
  type TerminalBenchOfficialCampaignState,
  type TerminalBenchOfficialCampaignStateStore
} from "./official-campaign-runner.js";
import { createTerminalBenchOfficialCampaignStagePlan } from "./official-campaign-stages.js";
import type {
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialRunManifest
} from "./types.js";

const PARITY_FINGERPRINT = "a".repeat(64);
const OTHER_PARITY_FINGERPRINT = "b".repeat(64);

describe("Terminal-Bench official campaigns", () => {
  // Builds and checks 10,000 trial plans: 0.8 s alone, but past vitest's default 5 s while the
  // whole workspace suite runs beside it on a loaded machine. The budget below is for that load.
  it("expands a pinned manifest into 10,000 unique, one-grade Harbor jobs without changing accounting truth", () => {
    const manifest = baseManifest(["task-a", "task-b", "task-c"]);
    const originalCommand = [...manifest.command];
    const plan = createTerminalBenchOfficialCampaignPlan({
      campaignId: "alpha-10k",
      manifest,
      totalTrials: 10_000,
      concurrency: 64,
      expectedAgentParityFingerprint: PARITY_FINGERPRINT,
      now: "2026-07-16T00:00:00.000Z"
    });

    expect(plan.trials).toHaveLength(10_000);
    expect(new Set(plan.trials.map((trial) => trial.id))).toHaveLength(10_000);
    expect(new Set(plan.trials.map((trial) => trial.jobName))).toHaveLength(10_000);
    expect(new Set(plan.trials.map((trial) => trial.manifestId))).toHaveLength(10_000);
    expect(plan.trials.slice(0, 5).map((trial) => [trial.taskId, trial.repetition])).toEqual([
      ["task-a", 0],
      ["task-b", 0],
      ["task-c", 0],
      ["task-a", 1],
      ["task-b", 1]
    ]);
    expect(plan.accounting).toEqual({
      plannedTrials: 10_000,
      completedOfficialGraderTrials: 0,
      completedIntegrationTrials: 0,
      dryRunTrials: 0
    });
    expect(plan.integrity).toMatchObject({
      strictAgentParity: true,
      oneOfficialGradePerTrial: true,
      nestedRunnerConcurrency: 1,
      tokenTurnCostCapsPresent: false
    });

    const expanded = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[9_999]!);
    expect(expanded.manifest.taskIds).toEqual([expanded.taskId]);
    expect(expanded.manifest.excludeTaskIds).toEqual([]);
    expect(expanded.manifest.nAttempts).toBe(1);
    expect(expanded.manifest.nConcurrent).toBe(1);
    expect(expanded.manifest.agentKwargs).toContain("omega_agent_parity=1");
    expect(expanded.manifest.command).toContain(expanded.jobName);
    expect(expanded.manifest.command).not.toEqual(originalCommand);
    expect(manifest.command).toEqual(originalCommand);
  }, 30_000);

  it("reads the isolated-verifier module a fixed number of times, however many trials the plan expands", () => {
    const manifest = baseManifest(["task-a", "task-b", "task-c"]);
    const modulePath = manifest.verifierIsolation!.modulePath;
    const verifierModuleReadsWhilePlanning = (totalTrials: number): number => {
      let reads = 0;
      const readFileSync = fs.readFileSync;
      fs.readFileSync = function (this: unknown, ...args: unknown[]) {
        if (String(args[0]) === modulePath) {
          reads += 1;
        }
        return Reflect.apply(readFileSync, this, args);
      } as typeof fs.readFileSync;
      syncBuiltinESMExports();
      try {
        createTerminalBenchOfficialCampaignPlan({
          campaignId: "verifier-reads",
          manifest,
          totalTrials,
          concurrency: 1,
          expectedAgentParityFingerprint: PARITY_FINGERPRINT,
          now: "2026-07-16T00:00:00.000Z"
        });
      } finally {
        fs.readFileSync = readFileSync;
        syncBuiltinESMExports();
      }
      return reads;
    };

    const oneTrial = verifierModuleReadsWhilePlanning(1);
    expect(oneTrial).toBeGreaterThan(0);
    expect(verifierModuleReadsWhilePlanning(500)).toBe(oneTrial);
  });

  it("re-verifies the isolated-verifier module bytes when it expands a planned trial for launch", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-verifier-drift-"));
    try {
      const shippedModulePath = baseManifest(["task-a"]).verifierIsolation!.modulePath;
      const verifierModulePath = path.join(root, path.basename(shippedModulePath));
      await copyFile(shippedModulePath, verifierModulePath);
      const plan = createTerminalBenchOfficialCampaignPlan({
        campaignId: "verifier-drift",
        manifest: baseManifest(["task-a", "task-b"], { verifierModulePath }),
        totalTrials: 2,
        concurrency: 1,
        expectedAgentParityFingerprint: PARITY_FINGERPRINT,
        now: "2026-07-16T00:00:00.000Z"
      });
      expect(() => expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[1]!)).not.toThrow();

      await appendFile(verifierModulePath, "\n# changed after planning\n");
      expect(() => expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[1]!)).toThrow(
        /isolated-verifier module or policy binding drift/i
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects unpinned, unscoped, non-parity, capped, oversized, or implicit-concurrency plans", () => {
    expect(() => createTerminalBenchOfficialCampaignPlan({
      campaignId: "too-large",
      manifest: baseManifest(["task-a"]),
      totalTrials: 10_001,
      concurrency: 1
    })).toThrow(/between 1 and 10000/i);
    expect(() => createTerminalBenchOfficialCampaignPlan({
      campaignId: "bad-concurrency",
      manifest: baseManifest(["task-a"]),
      totalTrials: 1,
      concurrency: 0
    })).toThrow(/concurrency/i);
    expect(() => createTerminalBenchOfficialCampaignPlan({
      campaignId: "no-task-scope",
      manifest: baseManifest([]),
      totalTrials: 1,
      concurrency: 1
    })).toThrow(/explicit non-empty.*taskIds/i);
    expect(() => createTerminalBenchOfficialCampaignPlan({
      campaignId: "no-parity",
      manifest: baseManifest(["task-a"], { agentKwargs: [] }),
      totalTrials: 1,
      concurrency: 1
    })).toThrow(/omega_agent_parity=1/i);
    expect(() => createTerminalBenchOfficialCampaignPlan({
      campaignId: "turn-cap",
      manifest: baseManifest(["task-a"], {
        agentKwargs: ["omega_agent_parity=1", "omega_max_turns=12"]
      }),
      totalTrials: 1,
      concurrency: 1
    })).toThrow(/turn.*caps|caps.*turn/i);
    expect(() => createTerminalBenchOfficialCampaignPlan({
      campaignId: "completion-token-cap",
      manifest: baseManifest(["task-a"], {
        agentKwargs: ["omega_agent_parity=1", "max_completion_tokens=12"]
      }),
      totalTrials: 1,
      concurrency: 1
    })).toThrow(/token.*caps|caps.*token/i);

    const unpinned = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      agent: "omega",
      model: "openai/test",
      datasetName: "terminal-bench",
      taskIds: ["task-a"],
      outputPath: "jobs",
      agentKwargs: ["omega_agent_parity=1"]
    });
    expect(() => createTerminalBenchOfficialCampaignPlan({
      campaignId: "unpinned",
      manifest: unpinned,
      totalTrials: 1,
      concurrency: 1
    })).toThrow(/pinned dataset/i);
  });

  it("keeps dry-run and integration-test executions out of official grader counts", async () => {
    const plan = smallPlan(4, 2);
    const dryRun = await runTerminalBenchOfficialCampaign({ plan, mode: "dry-run" });
    expect(dryRun.state).toBeUndefined();
    expect(dryRun.summary).toMatchObject({
      plannedTrials: 4,
      launchedThisRun: 0,
      dryRunTrials: 4,
      completedIntegrationTrials: 0,
      completedOfficialGraderTrials: 0
    });

    let active = 0;
    let peak = 0;
    const integration = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "integration-test",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return graderBackedResult(plan, trial, true);
      }
    });
    expect(peak).toBe(2);
    expect(integration.summary).toMatchObject({
      launchedThisRun: 4,
      dryRunTrials: 0,
      completedIntegrationTrials: 4,
      completedOfficialGraderTrials: 0,
      remainingTrials: 0
    });
  });

  it("counts both official passes and official failures as completed grader-backed trials", async () => {
    const plan = smallPlan(2, 2);
    const result = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => graderBackedResult(plan, trial, trial.ordinal === 0)
    });

    expect(result.summary).toMatchObject({
      completedOfficialGraderTrials: 2,
      resolvedOfficialGraderTrials: 1,
      unresolvedOfficialGraderTrials: 1,
      completedIntegrationTrials: 0,
      failedTrials: 0,
      remainingTrials: 0,
      agentParityFingerprint: PARITY_FINGERPRINT
    });
  });

  it("accepts Harbor's dataset-qualified task identity for a pinned campaign trial", () => {
    const plan = smallPlan(1, 1);
    const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);
    const result = graderBackedResult(plan, trial, true);
    const namespacedTaskId = `${plan.baseManifest.datasetName}/${trial.taskId}`;
    const namespacedResult = {
      ...result,
      evidence: {
        ...result.evidence,
        summary: {
          ...result.evidence.summary,
          resolvedTaskIds: [namespacedTaskId]
        },
        trials: result.evidence.trials.map((officialTrial) => ({
          ...officialTrial,
          taskId: namespacedTaskId
        }))
      }
    };

    expect(() => createTerminalBenchOfficialCampaignTrialReceipt({
      plan,
      trial,
      executionMode: "official",
      result: namespacedResult,
      now: "2026-07-16T00:02:00.000Z"
    })).not.toThrow();
  });

  it("resumes by skipping only valid matching receipts and reruns a corrupted completion", async () => {
    const plan = smallPlan(3, 2);
    const initialStore = new InMemoryTerminalBenchOfficialCampaignStateStore();
    const first = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store: initialStore,
      executor: async (trial) => graderBackedResult(plan, trial, true)
    });
    expect(first.summary.completedOfficialGraderTrials).toBe(3);

    let resumedCalls = 0;
    const resumed = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store: initialStore,
      executor: async (trial) => {
        resumedCalls += 1;
        return graderBackedResult(plan, trial, true);
      }
    });
    expect(resumedCalls).toBe(0);
    expect(resumed.summary).toMatchObject({
      launchedThisRun: 0,
      skippedFromValidReceipts: 3,
      completedOfficialGraderTrials: 3
    });

    const corruptedState = structuredClone(resumed.state!);
    const corruptRecord = corruptedState.trials[1]!;
    const corruptReceipt = { ...corruptRecord.receipt!, id: "tampered-receipt" };
    const corruptTrials = corruptedState.trials.map((record, index) =>
      index === 1 ? { ...record, receipt: corruptReceipt } : record
    );
    const corruptStore = new SeededStateStore({ ...corruptedState, trials: corruptTrials });
    let repairCalls = 0;
    const repaired = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store: corruptStore,
      executor: async (trial) => {
        repairCalls += 1;
        return graderBackedResult(plan, trial, true);
      }
    });
    expect(repairCalls).toBe(1);
    expect(repaired.summary).toMatchObject({
      launchedThisRun: 1,
      skippedFromValidReceipts: 2,
      invalidatedStoredReceipts: 1,
      completedOfficialGraderTrials: 3
    });
  });

  it("fails closed on a missing official grade or strict-parity fingerprint drift", async () => {
    const plan = smallPlan(2, 2);
    const result = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => trial.ordinal === 0
        ? graderBackedResult(plan, trial, null)
        : graderBackedResult(plan, trial, true, OTHER_PARITY_FINGERPRINT)
    });

    expect(result.summary).toMatchObject({
      completedOfficialGraderTrials: 0,
      failedTrials: 2,
      remainingTrials: 2
    });
    expect(result.state?.trials.every((trial) => trial.status === "failed")).toBe(true);
    expect(result.state?.trials[0]?.lastError).toMatch(/official.*grade|grader/i);
    expect(result.state?.trials[1]?.lastError).toMatch(/fingerprint/i);
  });

  it("refuses promotion receipts without passed bridge proof or clean integrity evidence", () => {
    const plan = smallPlan(1, 1);
    const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);
    const valid = graderBackedResult(plan, trial, true);
    const createReceipt = (result: typeof valid) => createTerminalBenchOfficialCampaignTrialReceipt({
      plan,
      trial,
      executionMode: "official",
      result,
      now: "2026-07-16T00:02:00.000Z"
    });

    expect(() => createReceipt(valid)).not.toThrow();

    const withoutBridgeProof = structuredClone(valid);
    delete (withoutBridgeProof.evidence.trials[0] as {
      bridgeVerification?: unknown;
    }).bridgeVerification;
    expect(() => createReceipt(withoutBridgeProof)).toThrow(/without passed bridge verification/i);

    const withoutExecutedCommand = structuredClone(valid);
    delete (withoutExecutedCommand.evidence.trials[0]!.bridgeVerification as {
      executedCommand?: unknown;
    }).executedCommand;
    expect(() => createReceipt(withoutExecutedCommand)).toThrow(/without passed bridge verification/i);

    const withIntegrityViolation = {
      ...valid,
      evidence: {
        ...valid.evidence,
        summary: { ...valid.evidence.summary, integrityViolations: 1 }
      }
    };
    expect(() => createReceipt(withIntegrityViolation)).toThrow(/integrity violations/i);

    const withBlockedIntegrityAttempt = {
      ...valid,
      evidence: {
        ...valid.evidence,
        summary: { ...valid.evidence.summary, blockedIntegrityAttempts: 1 }
      }
    };
    expect(() => createReceipt(withBlockedIntegrityAttempt)).toThrow(/blocked integrity attempts/i);
  });

  it("accepts an imported current alpha receipt projection for strict promotion", () => {
    const plan = smallPlan(1, 1);
    const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);
    const current = graderBackedResult(plan, trial, true);
    const officialTrial = current.evidence.trials[0]!;
    const currentReceipt = {
      ...officialTrial.agentParity!,
      protocol: "omega-alpha-parity-receipt/v4",
      releaseTaskId: trial.taskId,
      releaseTaskBindingSha256: "c".repeat(64)
    };
    const evidence = {
      ...current.evidence,
      trials: [{
        ...officialTrial,
        agentParity: currentReceipt as typeof officialTrial.agentParity
      }]
    };

    expect(() => createTerminalBenchOfficialCampaignTrialReceipt({
      plan,
      trial,
      executionMode: "official",
      result: { receipt: current.receipt, evidence },
      now: "2026-07-16T00:02:00.000Z"
    })).not.toThrow();

    const unboundEvidence = {
      ...evidence,
      trials: [{
        ...evidence.trials[0]!,
        agentParity: {
          ...currentReceipt,
          releaseTaskBindingSha256: "not-a-sha256"
        } as typeof officialTrial.agentParity
      }]
    };
    expect(() => createTerminalBenchOfficialCampaignTrialReceipt({
      plan,
      trial,
      executionMode: "official",
      result: { receipt: current.receipt, evidence: unboundEvidence },
      now: "2026-07-16T00:02:00.000Z"
    })).toThrow(/strict agent-parity evidence is invalid/i);
  });

  it("defers an ungraded provider transport failure to a future fresh-process resume", async () => {
    const plan = smallPlan(1, 1);
    const store = new InMemoryTerminalBenchOfficialCampaignStateStore();
    let firstRunCalls = 0;
    const first = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store,
      executor: async (trial) => {
        firstRunCalls += 1;
        expect(trial.manifest.nAttempts).toBe(1);
        expect(trial.manifest.agentKwargs).toContain("omega_agent_parity=1");
        expect(trial.manifest.agentKwargs).not.toContain("omega_code_worker_process_retry_count=1");
        return ungradedProviderTransportResult(plan, trial);
      }
    });

    expect(firstRunCalls).toBe(1);
    expect(first.summary).toMatchObject({
      completedOfficialGraderTrials: 0,
      failedTrials: 0,
      retryableUngradedFailures: 1,
      remainingTrials: 1
    });
    expect(first.state?.trials[0]).toMatchObject({
      status: "retryable",
      launchCount: 1,
      retryableFailure: {
        protocol: "omega-terminal-bench-campaign-retryable-failure/v0",
        category: "provider_transport",
        causeCodes: ["ERR_HTTP2_INVALID_SESSION"]
      }
    });

    const resumed = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store,
      executor: async (trial) => graderBackedResult(plan, trial, true)
    });
    expect(resumed.summary).toMatchObject({
      launchedThisRun: 1,
      completedOfficialGraderTrials: 1,
      retryableUngradedFailures: 0,
      failedTrials: 0,
      remainingTrials: 0
    });
    expect(resumed.state?.trials[0]).toMatchObject({ status: "completed", launchCount: 2 });
  });

  it("defers a structured Codex request transport failure without the legacy exhaustion event", async () => {
    const plan = smallPlan(1, 1);
    const result = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => ungradedProviderTransportResult(plan, trial, {
        causeCodes: ["CODEX_TRANSPORT_REQUEST_FAILED"],
        includeTransientFailureExhausted: false
      })
    });

    expect(result.summary).toMatchObject({
      completedOfficialGraderTrials: 0,
      failedTrials: 0,
      retryableUngradedFailures: 1,
      remainingTrials: 1
    });
    expect(result.state?.trials[0]).toMatchObject({
      status: "retryable",
      retryableFailure: { causeCodes: ["CODEX_TRANSPORT_REQUEST_FAILED"] }
    });
  });

  it("defers a structured provider overload after bounded in-controller retries exhaust", async () => {
    const plan = smallPlan(1, 1);
    const result = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => ungradedProviderTransportResult(plan, trial, {
        causeCodes: ["OMEGA_PROVIDER_OVERLOADED"],
        includeTransientFailureExhausted: false
      })
    });

    expect(result.summary).toMatchObject({
      completedOfficialGraderTrials: 0,
      failedTrials: 0,
      retryableUngradedFailures: 1,
      remainingTrials: 1
    });
    expect(result.state?.trials[0]).toMatchObject({
      status: "retryable",
      retryableFailure: { causeCodes: ["OMEGA_PROVIDER_OVERLOADED"] }
    });
  });

  it("does not defer a free-text transport claim without the exact structured code or legacy event", async () => {
    const plan = smallPlan(1, 1);
    const result = await runTerminalBenchOfficialCampaign({
      plan,
      mode: "official",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => ungradedProviderTransportResult(plan, trial, {
        causeCodes: ["CodexTransportError CODEX_TRANSPORT_REQUEST_FAILED: TLS record integrity failure"],
        includeTransientFailureExhausted: false
      })
    });

    expect(result.summary).toMatchObject({
      completedOfficialGraderTrials: 0,
      failedTrials: 1,
      retryableUngradedFailures: 0,
      remainingTrials: 1
    });
    expect(result.state?.trials[0]?.status).toBe("failed");
  });

  it("persists atomic file state that a new runner instance can resume", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-official-campaign-"));
    try {
      const statePath = path.join(root, "campaign", "state.json");
      const plan = smallPlan(2, 1, path.join(root, "jobs"));
      await runTerminalBenchOfficialCampaign({
        plan,
        mode: "official",
        store: new FileTerminalBenchOfficialCampaignStateStore(statePath),
        executor: async (trial) => graderBackedResult(plan, trial, true)
      });

      let calls = 0;
      const resumed = await runTerminalBenchOfficialCampaign({
        plan,
        mode: "official",
        store: new FileTerminalBenchOfficialCampaignStateStore(statePath),
        executor: async (trial) => {
          calls += 1;
          return graderBackedResult(plan, trial, true);
        }
      });
      expect(calls).toBe(0);
      expect(resumed.summary).toMatchObject({
        skippedFromValidReceipts: 2,
        completedOfficialGraderTrials: 2
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("holds an exclusive file lease across concurrent resume attempts", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-official-campaign-lock-"));
    try {
      const statePath = path.join(root, "campaign", "state.json");
      const plan = smallPlan(1, 1, path.join(root, "jobs"));
      let markStarted: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let release: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = runTerminalBenchOfficialCampaign({
        plan,
        mode: "official",
        store: new FileTerminalBenchOfficialCampaignStateStore(statePath),
        executor: async (trial) => {
          markStarted();
          await blocked;
          return graderBackedResult(plan, trial, true);
        }
      });
      await started;
      await expect(runTerminalBenchOfficialCampaign({
        plan,
        mode: "official",
        store: new FileTerminalBenchOfficialCampaignStateStore(statePath),
        executor: async (trial) => graderBackedResult(plan, trial, true)
      })).rejects.toThrow(/locked/i);
      release();
      await first;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires an exact proof and fully resolved official receipt before scale promotion", async () => {
    const manifest = baseManifest(["task-a", "task-b"]);
    const exactParityProof = proof(PARITY_FINGERPRINT, manifest);
    const stageOne = createTerminalBenchOfficialCampaignStagePlan({
      campaignId: "strict-scale",
      manifest,
      stage: 1,
      concurrency: 1,
      exactParityProof,
      now: "2026-07-16T00:00:00.000Z"
    });
    const completed = await runTerminalBenchOfficialCampaign({
      plan: stageOne,
      mode: "official",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => graderBackedResult(stageOne, trial, true)
    });
    const receipt = createTerminalBenchOfficialCampaignReceipt({
      plan: stageOne,
      state: completed.state!,
      summary: completed.summary,
      now: "2026-07-16T00:02:00.000Z"
    });
    const stageTen = createTerminalBenchOfficialCampaignStagePlan({
      campaignId: "strict-scale",
      manifest,
      stage: 10,
      concurrency: 2,
      exactParityProof,
      previousCampaignReceipt: receipt,
      now: "2026-07-16T00:03:00.000Z"
    });
    expect(stageTen).toMatchObject({
      scaleStage: 10,
      previousCampaignReceiptId: receipt.id,
      exactParityProofId: exactParityProof.id,
      expectedAgentParityFingerprint: PARITY_FINGERPRINT
    });
    const completedTen = await runTerminalBenchOfficialCampaign({
      plan: stageTen,
      mode: "official",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => graderBackedResult(stageTen, trial, true)
    });
    const tenReceipt = createTerminalBenchOfficialCampaignReceipt({
      plan: stageTen,
      state: completedTen.state!,
      summary: completedTen.summary,
      now: "2026-07-16T00:03:30.000Z"
    });
    const stageHundred = createTerminalBenchOfficialCampaignStagePlan({
      campaignId: "strict-scale",
      manifest,
      stage: 100,
      concurrency: 4,
      exactParityProof,
      previousCampaignReceipt: tenReceipt,
      now: "2026-07-16T00:03:45.000Z"
    });
    expect(stageHundred).toMatchObject({
      scaleStage: 100,
      totalTrials: 100,
      previousCampaignReceiptId: tenReceipt.id
    });

    const unresolved = await runTerminalBenchOfficialCampaign({
      plan: stageOne,
      mode: "official",
      store: new InMemoryTerminalBenchOfficialCampaignStateStore(),
      executor: async (trial) => graderBackedResult(stageOne, trial, false)
    });
    const unresolvedReceipt = createTerminalBenchOfficialCampaignReceipt({
      plan: stageOne,
      state: unresolved.state!,
      summary: unresolved.summary,
      now: "2026-07-16T00:04:00.000Z"
    });
    expect(() => createTerminalBenchOfficialCampaignStagePlan({
      campaignId: "strict-scale",
      manifest,
      stage: 10,
      concurrency: 1,
      exactParityProof,
      previousCampaignReceipt: unresolvedReceipt
    })).toThrow(/not eligible to promote/i);
  }, 30_000); // Asserts the promotion rule, not speed. 4.5-4.9 s in three full `pnpm test` runs on 4 vCPUs and 5.7 s in a fourth (past the 5 s default); 30 s is 5x the largest.
});

function baseManifest(
  taskIds: readonly string[],
  overrides: { readonly agentKwargs?: readonly string[]; readonly verifierModulePath?: string } = {}
): TerminalBenchOfficialRunManifest {
  return createTerminalBenchOfficialRunManifest({
    runner: "harbor",
    harborExecutable: process.execPath,
    agent: "omega",
    model: "openai/test",
    dataset: "terminal-bench@2.0",
    outputPath: "jobs/alpha-campaign",
    taskIds,
    nConcurrent: 8,
    nAttempts: 5,
    agentKwargs: overrides.agentKwargs ?? ["omega_agent_parity=1", "omega_runtime_mode=standard"],
    agentEnv: ["OMEGA_TB_AGENT_PARITY=1"],
    ...(overrides.verifierModulePath !== undefined
      ? { verifierIsolation: { modulePath: overrides.verifierModulePath } }
      : {})
  });
}

function smallPlan(totalTrials: number, concurrency: number, outputPath?: string): TerminalBenchOfficialCampaignPlan {
  const manifest = outputPath === undefined
    ? baseManifest(["task-a", "task-b"])
    : createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: process.execPath,
      agent: "omega",
      model: "openai/test",
      dataset: "terminal-bench@2.0",
      outputPath,
      taskIds: ["task-a", "task-b"],
      agentKwargs: ["omega_agent_parity=1"]
    });
  return createTerminalBenchOfficialCampaignPlan({
    campaignId: "strict-alpha",
    manifest,
    totalTrials,
    concurrency,
    expectedAgentParityFingerprint: PARITY_FINGERPRINT,
    now: "2026-07-16T00:00:00.000Z"
  });
}

function proof(sharedFingerprint: string, manifest: TerminalBenchOfficialRunManifest) {
  return createTerminalBenchOfficialCampaignExactParityProof({
    receiptProtocol: "omega-agent-parity-receipt/v1",
    profileId: "alpha-parity-v1",
    sharedFingerprint,
    backend: "openai",
    provider: "openai",
    providerId: "openai/test",
    model: "openai/test",
    openAiOAuthUsed: true,
    standardBridge: true,
    singleRelay: true,
    replayDisabled: true,
    rsiEnabled: false,
    unboundedRuntime: true,
    runtimeCapsApplied: false,
    successfulControllerRuns: 1,
    benchmarkSideExtras: 0
  }, "runner fixture", manifest);
}

function graderBackedResult(
  plan: TerminalBenchOfficialCampaignPlan,
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  isResolved: boolean | null,
  parityFingerprint = PARITY_FINGERPRINT
) {
  const evidence = officialEvidence(plan, trial, isResolved, parityFingerprint);
  const receipt = createTerminalBenchOfficialRunExecutionReceipt({
    manifest: trial.manifest,
    startedAt: "2026-07-16T00:00:00.000Z",
    endedAt: "2026-07-16T00:01:00.000Z",
    exitCode: 0,
    expectedRunDir: trial.expectedRunDir,
    importAttempted: true,
    evidence,
    evidencePath: path.join(trial.expectedRunDir, "omega-official-evidence.json")
  });
  return { receipt, evidence };
}

function ungradedProviderTransportResult(
  plan: TerminalBenchOfficialCampaignPlan,
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  options: {
    readonly causeCodes?: readonly string[];
    readonly includeTransientFailureExhausted?: boolean;
  } = {}
) {
  const result = graderBackedResult(plan, trial, null);
  const failedTrial = result.evidence.trials[0]!;
  const includeTransientFailureExhausted = options.includeTransientFailureExhausted ?? true;
  const progressEvents = [
    ...(includeTransientFailureExhausted
      ? [{ stage: "code_worker_process_transient_failure_exhausted" }]
      : []),
    { stage: "bridge_failed" }
  ];
  return {
    ...result,
    evidence: {
      ...result.evidence,
      summary: {
        ...result.evidence.summary,
        failureModeCounts: { RuntimeError: 1 }
      },
      trials: [{
        ...failedTrial,
        failureMode: "RuntimeError",
        bridgeTransportFailure: {
          protocol: "omega-terminal-bench-provider-transport-failure/v0" as const,
          category: "provider_transport" as const,
          retryable: true as const,
          causeCodes: options.causeCodes ?? ["ERR_HTTP2_INVALID_SESSION"]
        },
        bridgeProgress: {
          protocol: "omega-terminal-bench-bridge-progress/v0" as const,
          eventCount: progressEvents.length,
          stageCounts: {
            ...(includeTransientFailureExhausted
              ? { code_worker_process_transient_failure_exhausted: 1 }
              : {}),
            bridge_failed: 1
          },
          attemptStarts: 1,
          attemptExits: 0,
          attemptTimeouts: 0,
          processRetries: 0,
          bridgeRetries: 0,
          bridgeDone: false,
          bridgeFailed: true,
          events: progressEvents
        }
      }]
    }
  };
}

function officialEvidence(
  _plan: TerminalBenchOfficialCampaignPlan,
  trial: TerminalBenchOfficialCampaignExpandedTrial,
  isResolved: boolean | null,
  parityFingerprint: string
): TerminalBenchOfficialRunEvidence {
  const failureMode = isResolved === true ? "none" : isResolved === false ? "reward_0" : "ungraded";
  return {
    id: `evidence-${trial.id}`,
    importedAt: "2026-07-16T00:01:01.000Z",
    runDir: trial.expectedRunDir,
    resultsPath: path.join(trial.expectedRunDir, "result.json"),
    metadataPath: path.join(trial.expectedRunDir, "config.json"),
    manifest: trial.manifest,
    metadata: {
      runId: trial.jobName,
      taskIds: [trial.taskId],
      excludeTaskIds: [],
      nAttempts: 1,
      nConcurrentTrials: 1
    },
    summary: {
      totalTrials: 1,
      resolvedTrials: isResolved === true ? 1 : 0,
      unresolvedTrials: isResolved === true ? 0 : 1,
      accuracy: isResolved === true ? 1 : 0,
      passAtK: {},
      resolvedTaskIds: isResolved === true ? [trial.taskId] : [],
      unresolvedTaskIds: isResolved === true ? [] : [trial.taskId],
      failureModeCounts: { [failureMode]: 1 },
      integrityViolations: 0,
      blockedIntegrityAttempts: 0,
      agentParityStatus: "passed",
      agentParityTrialCount: 1,
      agentParityMissingCount: 0,
      agentParityInvalidCount: 0,
      agentParityDistinctFingerprints: [parityFingerprint],
      agentParityExpectedAlphaFingerprint: parityFingerprint,
      agentParityExpectedAlphaFingerprintConsistent: true,
      agentParityAttemptCount: 1,
      agentParityAttemptCountViolations: 0,
      agentParityBenchmarkSideExtraViolations: 0,
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 1,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0
    },
    trials: [{
      id: `harbor-${trial.id}`,
      trialName: `${trial.taskId}__${trial.id}`,
      taskId: trial.taskId,
      attemptIndex: 0,
      isResolved,
      failureMode,
      parserStatusCounts: {},
      integrityViolations: 0,
      blockedIntegrityAttempts: 0,
      agentParityStatus: "present",
      agentParity: {
        protocol: "omega-agent-parity-receipt/v1",
        sharedFingerprint: parityFingerprint,
        profileId: "alpha-parity-v1",
        declaredSurface: {
          surfaceName: "benchmark",
          promptHash: "prompt",
          toolInventoryHash: "tools",
          sandboxId: "sandbox",
          approvalMode: "never",
          durabilityBackend: "file",
          rsiEnabled: false
        }
      },
      parityMode: {
        profileId: "alpha-parity-v1",
        attemptCount: 1,
        benchmarkSide: {
          decomposition: false,
          adversarialVerification: false,
          proofSearch: false,
          processRetry: false,
          replay: false,
          multiModelRelay: false
        }
      },
      bridgeVerification: {
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "passed",
        passed: true,
        missingFields: [],
        verificationCommand: "python3 /tmp/omega_probe_task.py",
        observedOutput: "OMEGA_PROBE_PASS: task=complete assertions=3",
        assetGrounding: "The task statement and README define the behavior exercised by the probe.",
        notStubReason: "The implementation executes the real task path and returns its observed result.",
        executedCommand: {
          commandSha256: "c".repeat(64),
          commandPreview: "python3 /tmp/omega_probe_task.py",
          cwd: "/app",
          exitCode: 0,
          timedOut: false,
          outputPreview: "OMEGA_PROBE_PASS: task=complete assertions=3"
        }
      }
    }],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      bridgeBlockedIntegrityAttempts: 0,
      agentParity: { required: true, status: "passed" },
      antiLeakNotes: []
    }
  };
}

class SeededStateStore implements TerminalBenchOfficialCampaignStateStore {
  constructor(private state: TerminalBenchOfficialCampaignState) {}

  async load(): Promise<TerminalBenchOfficialCampaignState> {
    return structuredClone(this.state);
  }

  async save(state: TerminalBenchOfficialCampaignState): Promise<void> {
    this.state = structuredClone(state);
  }
}
