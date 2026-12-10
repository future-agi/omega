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
import {
  TERMINAL_BENCH_LEARNING_BENCHMARK,
  captureTerminalBenchFeedbackToLearning,
  isTerminalBenchFeedbackLearnable,
  terminalBenchFeedbackToBenchmarkOutcomes,
  terminalBenchFeedbackToLearningExperiences
} from "./official-learning-feed.js";

/**
 * The Terminal-Bench → continual-learning feed. These prove the in-product close-the-loop: a REAL
 * redacted official failure feedback maps to review-gated learning the engine captures as candidate
 * (never auto-promoted), carries NO raw task content, and is refused entirely when the feedback is not
 * certified redacted (fail-closed).
 */
describe("terminal-bench official learning feed", () => {
  const feedback = () =>
    createTerminalBenchOfficialFailureFeedback({
      evidence: redactedEvidenceFixture(),
      evidencePath: "official-evidence.json",
      now: "2026-06-05T12:41:00.000Z"
    });

  it("maps a redacted failure feedback to benchmark outcomes carrying only generalizable lessons", () => {
    const fb = feedback();
    expect(fb.trialSignals.length).toBeGreaterThan(0); // the fixture's unresolved trial yields a signal

    const outcomes = terminalBenchFeedbackToBenchmarkOutcomes(fb);
    expect(outcomes.length).toBe(fb.trialSignals.length);
    const unresolved = outcomes.find((o) => o.taskId === "task-b");
    expect(unresolved).toMatchObject({
      benchmark: TERMINAL_BENCH_LEARNING_BENCHMARK,
      taskId: "task-b",
      resolved: false,
      failureMode: "reward_0",
      model: "futureagi/omega-terminal"
    });
    expect(unresolved?.lesson).toBeTruthy();
    // Audit-only evidence refs — never raw task content.
    expect(unresolved?.evidenceRefs?.every((ref) => ref.startsWith("omega://"))).toBe(true);
    // The lesson must not contain leaked task private content markers.
    expect(JSON.stringify(outcomes)).not.toContain("redacted-b"); // the instruction hash never crosses
  });

  it("produces review-gated learning experiences (benchmarkPrivate => never auto-promote)", () => {
    const experiences = terminalBenchFeedbackToLearningExperiences(feedback());
    expect(experiences.length).toBeGreaterThan(0);
    for (const experience of experiences) {
      expect(experience.kind).toBe("evaluation");
      expect(experience.metadata?.benchmarkPrivate).toBe(true);
      expect(experience.source).toContain("terminal-bench/official/");
    }
    // A failed task's lesson rides in as a correction.
    expect(experiences.some((e) => typeof e.correction === "string" && e.correction.length > 0)).toBe(true);
  });

  it("is FAIL-CLOSED: refuses a feedback not certified redacted / non-promotable", () => {
    const fb = feedback();
    const tampered = { ...fb, integrity: { ...fb.integrity, instructionsRedacted: false as unknown as true } };
    expect(isTerminalBenchFeedbackLearnable(tampered)).toBe(false);
    expect(terminalBenchFeedbackToBenchmarkOutcomes(tampered)).toEqual([]);
    expect(terminalBenchFeedbackToLearningExperiences(tampered)).toEqual([]);

    const promotionTampered = { ...fb, integrity: { ...fb.integrity, promotionAllowed: true as unknown as false } };
    expect(terminalBenchFeedbackToLearningExperiences(promotionTampered)).toEqual([]);
  });

  it("honors a stricter per-lesson redaction gate supplied by the caller", () => {
    const dropAll = terminalBenchFeedbackToLearningExperiences(feedback(), { isRedacted: () => false });
    expect(dropAll).toEqual([]);
  });

  it("closes the loop in-product: captures into the engine as CANDIDATE, never promoted", async () => {
    const store = new InMemoryLearningStore();
    const memory = new InMemoryMemoryStore();
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: (record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "tb_learner",
      name: "Terminal Bench Learner",
      instructions: "Resolve terminal tasks.",
      model: "futureagi/omega-terminal",
      learning: { mode: "automatic" } // even in AUTOMATIC mode, benchmarkPrivate must block promotion
    };

    const items = await captureTerminalBenchFeedbackToLearning(engine, agent, feedback());
    expect(items.length).toBeGreaterThan(0);
    // The review-gate holds: nothing auto-promoted despite automatic mode.
    expect(items.every((item) => item.status !== "promoted" && item.status !== "approved")).toBe(true);
    expect(items.every((item) => item.metadata?.benchmarkPrivate === true)).toBe(true);
    // Promotion is explicitly blocked at the engine boundary.
    await expect(engine.promote(agent, items[0]!)).rejects.toThrow("non-promotable");
  });
});

function redactedEvidenceFixture(): TerminalBenchOfficialRunEvidence {
  return {
    id: "tb-official-evidence-learning-feed",
    importedAt: "2026-06-05T12:00:00.000Z",
    runDir: "/runs/tbench",
    resultsPath: "/runs/tbench/results.json",
    metadataPath: "/runs/tbench/run_metadata.json",
    metadata: {
      runId: "omega-learning-feed-run",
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
