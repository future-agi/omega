import { describe, expect, it } from "vitest";
import {
  ContinualLearningEngine,
  InMemoryLearningStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type MemoryRecord
} from "@omega/core";
import { createTerminalBenchOfficialFailureFeedback } from "./official-failure-feedback.js";
import type { TerminalBenchOfficialRunEvidence } from "./types.js";
import { feedWeakTaskOutcomesToLearning } from "./weak-task-feeder.js";

/**
 * Phase 4D — weak-task feeder hook tests.
 *
 * Falsifiable controls:
 *   1. Default OFF — a completed run does NOT produce learning rows (byte-identical no-op).
 *   2. ON + certified-redacted — weak-task rows ARE produced (captured into the engine).
 *   3. Uncertified feedback — feeder REFUSES (fail-closed, zero rows, zero side-effects).
 */

function makeEngine(): { engine: ContinualLearningEngine; store: InMemoryLearningStore } {
  const store = new InMemoryLearningStore();
  const memory = new InMemoryMemoryStore();
  const engine = new ContinualLearningEngine({
    store,
    writeMemory: (record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">) => memory.put(record)
  });
  return { engine, store };
}

const testAgent: AgentSpec = {
  id: "tb_weak_task_feeder_agent",
  name: "TB Weak Task Feeder Agent",
  instructions: "Resolve terminal tasks.",
  model: "futureagi/omega-terminal",
  learning: { mode: "automatic" }
};

function redactedEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  return {
    id: "tb-weak-task-feeder-evidence",
    importedAt: "2026-06-05T12:00:00.000Z",
    runDir: "/runs/tbench",
    resultsPath: "/runs/tbench/results.json",
    metadataPath: "/runs/tbench/run_metadata.json",
    metadata: {
      runId: "omega-weak-task-feeder-run",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "futureagi/omega-terminal",
      taskIds: ["task-a", "task-b"],
      excludeTaskIds: []
    },
    summary: {
      totalTrials: 2,
      resolvedTrials: 1,
      unresolvedTrials: 1,
      accuracy: 0.5,
      passAtK: { "1": 0.5 },
      resolvedTaskIds: ["task-a"],
      unresolvedTaskIds: ["task-b"],
      failureModeCounts: { reward_0: 1 },
      integrityViolations: 0,
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationExecutedCommandMatched: 0,
      bridgeVerificationExecutedCommandMissing: 1,
      bridgeVerificationExecutedCommandFailed: 0,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      benchmarkPrivate: true
    },
    trials: [
      {
        trialName: "task-a__attempt-1",
        taskId: "task-a",
        instructionSha256: "redacted-a",
        instructionChars: 12,
        isResolved: true,
        failureMode: "none",
        parserStatusCounts: {},
        integrityViolations: 0
      },
      {
        trialName: "task-b__attempt-1",
        taskId: "task-b",
        instructionSha256: "redacted-b",
        instructionChars: 12,
        isResolved: false,
        failureMode: "reward_0",
        parserStatusCounts: {},
        integrityViolations: 0,
        bridgeVerification: {
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "passed",
          passed: true,
          missingFields: [],
          verificationCommand: "bash run-tests.sh",
          observedOutput: "official verifier failed",
          assetGrounding: "public tests",
          notStubReason: "real task path"
        }
      }
    ],
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      leaderboardCompatible: false,
      runKind: "public-subset",
      bridgeIntegrityViolations: 0,
      antiLeakNotes: []
    }
  };
}

function certifiedFeedback() {
  return createTerminalBenchOfficialFailureFeedback({
    evidence: redactedEvidenceFixture(),
    evidencePath: "official-evidence.json",
    now: "2026-06-05T12:41:00.000Z"
  });
}

describe("feedWeakTaskOutcomesToLearning — weak-task feeder hook", () => {
  // Control 1: Default OFF — with no `enabled` flag, no rows are produced.
  it("is OFF by default: no `enabled` flag → returns empty items and declineReason 'disabled'", async () => {
    const { engine } = makeEngine();
    const fb = certifiedFeedback();

    const result = await feedWeakTaskOutcomesToLearning(engine, testAgent, fb);

    expect(result.fed).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.declineReason).toBe("disabled");
  });

  it("is OFF when enabled is explicitly false: returns empty items and declineReason 'disabled'", async () => {
    const { engine } = makeEngine();
    const fb = certifiedFeedback();

    const result = await feedWeakTaskOutcomesToLearning(engine, testAgent, fb, { enabled: false });

    expect(result.fed).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.declineReason).toBe("disabled");
  });

  // Control 2: ON + certified-redacted feedback → weak-task rows are produced.
  it("ON + certified-redacted feedback: produces review-gated learning items (weak-task rows)", async () => {
    const { engine } = makeEngine();
    const fb = certifiedFeedback();

    const result = await feedWeakTaskOutcomesToLearning(engine, testAgent, fb, { enabled: true });

    expect(result.fed).toBe(true);
    expect(result.declineReason).toBeUndefined();
    expect(result.items.length).toBeGreaterThan(0);
    // All captured items are review-gated (benchmarkPrivate) and never auto-promoted.
    for (const item of result.items) {
      expect(item.metadata?.benchmarkPrivate).toBe(true);
      expect(item.status).not.toBe("promoted");
      expect(item.status).not.toBe("approved");
    }
  });

  // Control 3: Uncertified feedback → feeder REFUSES (fail-closed), zero rows, zero side-effects.
  it("FAIL-CLOSED: uncertified feedback (instructionsRedacted:false) → refused, zero items", async () => {
    const { engine } = makeEngine();
    const fb = certifiedFeedback();
    const tampered = { ...fb, integrity: { ...fb.integrity, instructionsRedacted: false as unknown as true } };

    const result = await feedWeakTaskOutcomesToLearning(engine, testAgent, tampered, { enabled: true });

    expect(result.fed).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.declineReason).toBe("uncertified");
  });

  it("FAIL-CLOSED: uncertified feedback (promotionAllowed:true) → refused, zero items", async () => {
    const { engine } = makeEngine();
    const fb = certifiedFeedback();
    const tampered = { ...fb, integrity: { ...fb.integrity, promotionAllowed: true as unknown as false } };

    const result = await feedWeakTaskOutcomesToLearning(engine, testAgent, tampered, { enabled: true });

    expect(result.fed).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.declineReason).toBe("uncertified");
  });

  it("FAIL-CLOSED: uncertified feedback (benchmarkPrivate:false) → refused, zero items", async () => {
    const { engine } = makeEngine();
    const fb = certifiedFeedback();
    const tampered = { ...fb, integrity: { ...fb.integrity, benchmarkPrivate: false as unknown as true } };

    const result = await feedWeakTaskOutcomesToLearning(engine, testAgent, tampered, { enabled: true });

    expect(result.fed).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.declineReason).toBe("uncertified");
  });

  it("FAIL-CLOSED: uncertified feedback (rawTrialInstructionImported:true) → refused, zero items", async () => {
    const { engine } = makeEngine();
    const fb = certifiedFeedback();
    const tampered = { ...fb, integrity: { ...fb.integrity, rawTrialInstructionImported: true as unknown as false } };

    const result = await feedWeakTaskOutcomesToLearning(engine, testAgent, tampered, { enabled: true });

    expect(result.fed).toBe(false);
    expect(result.items).toEqual([]);
    expect(result.declineReason).toBe("uncertified");
  });

  // Extra: a stricter caller-supplied isRedacted gate propagates through correctly.
  it("respects a caller-supplied isRedacted gate that drops all lessons", async () => {
    const { engine } = makeEngine();
    const fb = certifiedFeedback();

    const result = await feedWeakTaskOutcomesToLearning(engine, testAgent, fb, {
      enabled: true,
      bridgeOptions: { isRedacted: () => false }
    });

    // fed:true because the feedback-level gate passed; items empty because lessons all dropped.
    expect(result.fed).toBe(true);
    expect(result.items).toEqual([]);
    expect(result.declineReason).toBeUndefined();
  });
});
