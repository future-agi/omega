import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ContinualLearningEngine,
  FileLearningStore,
  InMemoryMemoryStore,
  benchmarkOutcomeToLearningExperience,
  benchmarkOutcomesToLearningExperiences,
  type AgentSpec,
  type BenchmarkTaskOutcome
} from "./index.js";

/**
 * The Track-C → Track-A feeder: benchmark outcomes become REVIEW-GATED learning. The two load-bearing
 * safety properties: (1) it only learns a GENERALIZABLE lesson, never the raw task; (2) every produced
 * experience is benchmarkPrivate, so the engine routes it to review and never auto-promotes it
 * (no leaderboard/benchmark contamination of the agent's applied conventions).
 */
describe("benchmark → learning bridge", () => {
  const failed: BenchmarkTaskOutcome = {
    benchmark: "terminal-bench",
    taskId: "swe-bench-fsspec",
    resolved: false,
    failureMode: "unset",
    model: "claude-sonnet-4-6",
    lesson: "When patching a method, mirror the sibling method's signature (use *args/**kwargs pass-through).",
    evidenceRefs: ["run_123"]
  };

  it("maps a FAILED task to a review-gated correction experience (no raw task content)", () => {
    const exp = benchmarkOutcomeToLearningExperience(failed)!;
    expect(exp.kind).toBe("evaluation");
    expect(exp.outcome).toBe("failed");
    expect(exp.correction).toContain("mirror the sibling");
    expect(exp.metadata?.benchmarkPrivate).toBe(true); // the review-gate
    expect(exp.metadata?.taskId).toBe("swe-bench-fsspec");
    expect(exp.tags).toEqual(expect.arrayContaining(["benchmark", "terminal-bench", "swe-bench-fsspec", "failed"]));
  });

  it("maps a RESOLVED task to a reinforcement experience", () => {
    const exp = benchmarkOutcomeToLearningExperience({ ...failed, resolved: true, failureMode: undefined })!;
    expect(exp.outcome).toBe("succeeded");
    expect(exp.lesson).toContain("mirror the sibling");
    expect(exp.correction).toBeUndefined();
    expect(exp.metadata?.benchmarkPrivate).toBe(true);
  });

  it("learns NOTHING when there is no generalizable lesson (never memorize the raw task)", () => {
    expect(benchmarkOutcomeToLearningExperience({ ...failed, lesson: undefined })).toBeUndefined();
    expect(benchmarkOutcomeToLearningExperience({ ...failed, lesson: "   " })).toBeUndefined();
  });

  it("honors a fail-closed redaction gate", () => {
    expect(benchmarkOutcomeToLearningExperience(failed, { isRedacted: () => false })).toBeUndefined();
    expect(benchmarkOutcomeToLearningExperience(failed, { isRedacted: () => true })).toBeDefined();
  });

  it("batch maps + drops the unsafe ones", () => {
    const exps = benchmarkOutcomesToLearningExperiences([failed, { ...failed, taskId: "x", lesson: undefined }]);
    expect(exps).toHaveLength(1);
    expect(exps[0]!.metadata?.taskId).toBe("swe-bench-fsspec");
  });

  it("END-TO-END: a benchmark lesson is captured as a REVIEW CANDIDATE, never auto-promoted (even on automatic policy)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-bench-learn-"));
    const memory = new InMemoryMemoryStore();
    const engine = new ContinualLearningEngine({
      store: new FileLearningStore(path.join(dir, "learning.json")),
      writeMemory: (record) => memory.put(record)
    });
    const agent: AgentSpec = {
      id: "bench_learner",
      name: "Bench Learner",
      instructions: "Learn from benchmarks (governed).",
      model: "echo",
      learning: { mode: "automatic", minConfidence: 0.5, scopes: ["agent"] } // automatic would normally auto-promote
    };

    const exp = benchmarkOutcomeToLearningExperience(failed)!;
    const items = await engine.captureExperience(agent, exp);

    expect(items.length).toBeGreaterThan(0);
    // benchmarkPrivate forces REVIEW: the item is a candidate, NOT promoted/approved, despite automatic mode.
    expect(items.every((i) => i.status !== "promoted" && i.status !== "approved")).toBe(true);
    // and it did NOT write an applied memory (promotion writes the memory; a candidate does not).
    expect((await memory.list("agent")).length).toBe(0);
  });
});
