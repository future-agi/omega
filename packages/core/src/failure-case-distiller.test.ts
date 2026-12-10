/**
 * Tests for `omega-failure-case-distiller/v0`.
 *
 * Anti-hollow, fail-closed, FALSIFIABLE tests (positive + negative; assert the value the claim is
 * about, never a tautology or a hardcoded literal):
 *   (1) DEFAULT-OFF: without `enabled:true` nothing is captured (and the sink stays empty).
 *   (2) POSITIVE: N FAILED outcomes with generalizable lessons → exactly N seeds captured into the
 *       REAL injected sink, each shaped by the REAL bridge (benchmarkPrivate review-gate present).
 *   (3) NEGATIVE / NO LEAK: an outcome whose lesson carries a task-private token is DROPPED by the
 *       injected redaction predicate — assert the private token NEVER appears in any captured seed.
 *   (4) PASSED outcome → NO failure-lesson (failures-only feeder).
 *   (5) DETERMINISM: same outcomes + same injections → identical captures (toEqual passes), and a
 *       second run on a fresh sink captures the byte-identical seeds.
 *   (6) The captured seed equals what the REAL bridge produces for the generalized seed-outcome
 *       (parity assertion — proves composition, not reimplementation).
 */
import { describe, expect, it } from "vitest";
import type { BenchmarkTaskOutcome } from "./benchmark-learning-bridge.js";
import { benchmarkOutcomeToLearningExperience } from "./benchmark-learning-bridge.js";
import { InMemoryEmbodiedLearningSink } from "./embodied-learning-loop.js";
import {
  distillFailures,
  isFailureDistillResult,
  OMEGA_FAILURE_CASE_DISTILLER_PROTOCOL,
  type FailureCaseDistillerOptions
} from "./failure-case-distiller.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const failA: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "swe-bench-fsspec",
  resolved: false,
  failureMode: "agent_timeout",
  model: "claude-opus-4-8",
  lesson: "Prefer absolute paths for file deliverables; relative paths broke under the harness cwd reset."
};

const failB: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "pandas-merge",
  resolved: false,
  failureMode: "unknown_agent_error",
  lesson: "Mirror the sibling method's signature (use *args/**kwargs pass-through) when patching."
};

// A FAILED outcome whose lesson leaks a task-private token — must be dropped, never captured.
const PRIVATE_TOKEN = "SECRET_FLAG_swe-bench-fsspec_answer_42";
const failLeaky: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "leaky-task",
  resolved: false,
  lesson: `The fix is to hardcode ${PRIVATE_TOKEN} into the patch.`
};

const passed: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "resolved-one",
  resolved: true,
  lesson: "This was easy; reuse the standard scaffold."
};

// Injected, deterministic redaction predicate: reject any lesson containing the private-token marker.
const rejectPrivate = (lesson: string): boolean => !lesson.includes("SECRET_FLAG");

const enabled: FailureCaseDistillerOptions = { enabled: true, isRedacted: rejectPrivate };

// ---------------------------------------------------------------------------
// (1) DEFAULT-OFF
// ---------------------------------------------------------------------------

describe("failure-case-distiller — default-OFF", () => {
  it("captures NOTHING when not explicitly enabled (sink stays empty)", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    const res = await distillFailures([failA, failB], sink, { isRedacted: rejectPrivate }); // no enabled
    expect(res.capturedCount).toBe(0);
    expect(sink.captured).toHaveLength(0);
    // ledger length still equals input length, every decision is "disabled"
    expect(res.decisions).toHaveLength(2);
    expect(res.decisions.every((d) => d.droppedReason === "disabled")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (2) POSITIVE: N failures → N seeds
// ---------------------------------------------------------------------------

describe("failure-case-distiller — positive capture", () => {
  it("turns N failed outcomes with generalizable lessons into N redacted seeds in the sink", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    const res = await distillFailures([failA, failB], sink, enabled);

    expect(res.examined).toBe(2);
    expect(res.capturedCount).toBe(2);
    expect(res.droppedCount).toBe(0);
    // pre-loaded into the REAL injected sink
    expect(sink.captured).toHaveLength(2);

    // each seed is a review-gated correction shaped by the bridge (NOT a hand-rolled object)
    for (const exp of sink.captured) {
      expect(exp.kind).toBe("evaluation");
      expect(exp.outcome).toBe("failed");
      expect(exp.metadata?.benchmarkPrivate).toBe(true); // governance review-gate
      expect(exp.tags).toEqual(expect.arrayContaining(["seed", "distilled-failure", "failed"]));
      // correction carries the GENERALIZED lesson, never a passed-only reinforcement
      expect(typeof exp.correction).toBe("string");
    }

    // assert the ACTUAL distilled content (not a literal echo) — lessons preserved through the bridge
    expect(sink.captured[0]!.correction).toContain("absolute paths");
    expect(sink.captured[1]!.correction).toContain("sibling method");
  });
});

// ---------------------------------------------------------------------------
// (3) NEGATIVE / NO LEAK
// ---------------------------------------------------------------------------

describe("failure-case-distiller — fail-closed, no leak", () => {
  it("DROPS a failed outcome whose lesson carries a task-private token (no leak into any seed)", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    const res = await distillFailures([failA, failLeaky, failB], sink, enabled);

    // the leaky one is dropped at the redaction gate; the two clean ones pass
    expect(res.capturedCount).toBe(2);
    const leakyDecision = res.decisions.find((d) => d.taskId === "leaky-task")!;
    expect(leakyDecision.captured).toBe(false);
    expect(leakyDecision.droppedReason).toBe("redaction-gate");
    expect(leakyDecision.experience).toBeUndefined();

    // THE LOAD-BEARING NEGATIVE ASSERTION: the private token appears NOWHERE in any captured seed.
    const serialized = JSON.stringify(sink.captured);
    expect(serialized).not.toContain(PRIVATE_TOKEN);
    expect(serialized).not.toContain("SECRET_FLAG");
  });

  it("drops a failed outcome with no generalizable lesson (no-lesson), capturing nothing for it", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    const noLesson: BenchmarkTaskOutcome = { ...failA, taskId: "blank", lesson: "   " };
    const res = await distillFailures([noLesson], sink, enabled);
    expect(res.capturedCount).toBe(0);
    expect(res.decisions[0]!.droppedReason).toBe("no-lesson");
    expect(sink.captured).toHaveLength(0);
  });

  it("an injected generalizer that yields empty fails closed (no-lesson)", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    const res = await distillFailures([failA], sink, {
      enabled: true,
      isRedacted: rejectPrivate,
      generalize: () => "   " // distilled to nothing → drop
    });
    expect(res.capturedCount).toBe(0);
    expect(res.decisions[0]!.droppedReason).toBe("no-lesson");
  });
});

// ---------------------------------------------------------------------------
// (4) PASSED → no failure-lesson
// ---------------------------------------------------------------------------

describe("failure-case-distiller — failures only", () => {
  it("a PASSED outcome produces NO failure seed", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    const res = await distillFailures([passed], sink, enabled);
    expect(res.capturedCount).toBe(0);
    expect(res.decisions[0]!.captured).toBe(false);
    expect(res.decisions[0]!.droppedReason).toBe("not-a-failure");
    expect(sink.captured).toHaveLength(0);
  });

  it("mixed batch: only the failures with safe lessons become seeds", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    const res = await distillFailures([passed, failA, failLeaky, failB], sink, enabled);
    expect(res.examined).toBe(4);
    expect(res.capturedCount).toBe(2); // failA + failB; passed skipped, leaky dropped
    const captured = res.decisions.filter((d) => d.captured).map((d) => d.taskId);
    expect(captured).toEqual(["swe-bench-fsspec", "pandas-merge"]);
  });
});

// ---------------------------------------------------------------------------
// (5) DETERMINISM
// ---------------------------------------------------------------------------

describe("failure-case-distiller — determinism", () => {
  it("same outcomes + same injections → identical captures on two fresh runs", async () => {
    const sinkA = new InMemoryEmbodiedLearningSink();
    const sinkB = new InMemoryEmbodiedLearningSink();
    const resA = await distillFailures([failA, failB], sinkA, enabled);
    const resB = await distillFailures([failA, failB], sinkB, enabled);
    expect(resB.seeds).toEqual(resA.seeds);
    expect(sinkB.captured).toEqual(sinkA.captured);
    expect(resB.decisions).toEqual(resA.decisions);
  });
});

// ---------------------------------------------------------------------------
// (6) COMPOSITION PARITY — proves it wires the REAL bridge, not a reimplementation
// ---------------------------------------------------------------------------

describe("failure-case-distiller — composes the real bridge", () => {
  it("the captured seed equals benchmarkOutcomeToLearningExperience on the generalized seed-outcome", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    await distillFailures([failA], sink, enabled);

    // reconstruct exactly what the distiller hands the bridge, then compare to the real bridge output
    const expected = benchmarkOutcomeToLearningExperience(
      {
        ...failA,
        resolved: false,
        lesson: failA.lesson!.trim(), // identity generalizer (default); distiller trims
        tags: ["seed", "distilled-failure"]
      },
      { isRedacted: rejectPrivate }
    );
    expect(sink.captured[0]).toEqual(expected);
  });

  it("isFailureDistillResult guard + protocol constant", async () => {
    const sink = new InMemoryEmbodiedLearningSink();
    const res = await distillFailures([failA], sink, enabled);
    expect(res.protocol).toBe(OMEGA_FAILURE_CASE_DISTILLER_PROTOCOL);
    expect(OMEGA_FAILURE_CASE_DISTILLER_PROTOCOL).toBe("omega-failure-case-distiller/v0");
    expect(isFailureDistillResult(res)).toBe(true);
    expect(isFailureDistillResult({})).toBe(false);
    expect(isFailureDistillResult(null)).toBe(false);
  });
});
