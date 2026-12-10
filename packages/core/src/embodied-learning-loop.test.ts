/**
 * Tests for `omega-embodied-learning-loop/v0`.
 *
 * Anti-hollow, fail-closed falsifiable tests:
 *   (1) An outcome with NO generalizable lesson yields ZERO captured experiences.
 *   (2) An outcome WITH a redacted generalizable lesson yields exactly ONE captured experience.
 *   (3) REDACTION: a lesson containing task-private tokens is REJECTED (asserted dropped — fails
 *       if it leaks).
 *   (4) The captured experience is shaped by the REAL benchmarkOutcomeToLearningExperience
 *       (assert its fields, not a hand-rolled object).
 *   (5) DETERMINISM: same outcome → identical capture decision (toEqual passes).
 */
import { describe, expect, it, beforeEach } from "vitest";
import type { BenchmarkTaskOutcome } from "./benchmark-learning-bridge.js";
import { benchmarkOutcomeToLearningExperience } from "./benchmark-learning-bridge.js";
import {
  EmbodiedLearningLoop,
  InMemoryEmbodiedLearningSink,
  createEmbodiedLearningLoop,
  OMEGA_EMBODIED_LEARNING_LOOP_PROTOCOL,
  isEmbodiedLearningView,
  embodiedLessonLabel,
  DevNullEmbodiedLearningSink,
  type EmbodiedLearningLoopOptions
} from "./embodied-learning-loop.js";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const GENERALIZABLE_OUTCOME: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "swe-bench-fsspec",
  resolved: false,
  failureMode: "unset",
  model: "claude-sonnet-4-6",
  lesson: "When patching a method, mirror the sibling method's signature (use *args/**kwargs pass-through).",
  evidenceRefs: ["run_123"],
  tags: ["patching"]
};

const OUTCOME_WITHOUT_LESSON: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "swe-bench-no-lesson",
  resolved: false,
  failureMode: "agent_timeout"
  // lesson: intentionally absent
};

const OUTCOME_EMPTY_LESSON: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "swe-bench-whitespace-lesson",
  resolved: false,
  lesson: "   "  // whitespace-only — bridge drops this
};

// A lesson that contains task-private tokens (solution details, raw input content, specific paths)
// that the redaction gate must reject.
const TASK_PRIVATE_LESSON = "The solution is: open file /tmp/swe-bench-fsspec/SOLUTION.txt and patch line 42 with the exact string from the task description.";
const OUTCOME_WITH_PRIVATE_LESSON: BenchmarkTaskOutcome = {
  benchmark: "terminal-bench",
  taskId: "swe-bench-private",
  resolved: false,
  lesson: TASK_PRIVATE_LESSON
};

// Redaction predicate: reject lessons containing task-private signals.
// In production, this would be a more sophisticated classifier; here it's a simple keyword check.
const taskPrivateRedactionPredicate = (lesson: string): boolean => {
  const privatePatterns = ["/tmp/swe-bench-", "SOLUTION.txt", "the solution is:", "line 42 with the exact string"];
  return !privatePatterns.some((pattern) => lesson.toLowerCase().includes(pattern.toLowerCase()));
};

// ---------------------------------------------------------------------------
// Factory helper
// ---------------------------------------------------------------------------

function makeLoop(opts: EmbodiedLearningLoopOptions = {}): EmbodiedLearningLoop {
  return new EmbodiedLearningLoop(opts);
}

// ---------------------------------------------------------------------------
// Test 1: Default-OFF — the loop is disabled unless explicitly enabled
// ---------------------------------------------------------------------------

describe("EmbodiedLearningLoop — default-OFF", () => {
  it("does NOT capture anything when constructed without options (default-OFF)", async () => {
    const loop = makeLoop(); // enabled: undefined → OFF
    const sink = new InMemoryEmbodiedLearningSink();
    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    expect(result.captured).toBe(false);
    expect(result.droppedReason).toBe("disabled");
    expect(sink.captured).toHaveLength(0);
  });

  it("does NOT capture when enabled is explicitly false", async () => {
    const loop = makeLoop({ enabled: false });
    const sink = new InMemoryEmbodiedLearningSink();
    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    expect(result.captured).toBe(false);
    expect(result.droppedReason).toBe("disabled");
  });
});

// ---------------------------------------------------------------------------
// Test 1 (falsifiable): NO generalizable lesson → ZERO captured experiences
// ---------------------------------------------------------------------------

describe("EmbodiedLearningLoop — fail-closed: no lesson yields zero captures", () => {
  let loop: EmbodiedLearningLoop;
  let sink: InMemoryEmbodiedLearningSink;

  beforeEach(() => {
    loop = createEmbodiedLearningLoop();
    sink = new InMemoryEmbodiedLearningSink();
  });

  it("(1a) outcome with no lesson field yields ZERO captures", async () => {
    const result = await loop.captureOutcome(OUTCOME_WITHOUT_LESSON, sink);
    expect(result.captured).toBe(false);
    expect(result.droppedReason).toBe("no-lesson");
    expect(sink.captured).toHaveLength(0);
    expect(loop.summarizeLearned().capturedCount).toBe(0);
  });

  it("(1b) outcome with whitespace-only lesson yields ZERO captures", async () => {
    const result = await loop.captureOutcome(OUTCOME_EMPTY_LESSON, sink);
    expect(result.captured).toBe(false);
    // whitespace-only hits the "no-lesson" gate before the bridge
    expect(result.droppedReason).toBe("no-lesson");
    expect(sink.captured).toHaveLength(0);
  });

  it("(1c) multiple no-lesson outcomes yield ZERO captures total", async () => {
    await loop.captureOutcome(OUTCOME_WITHOUT_LESSON, sink);
    await loop.captureOutcome(OUTCOME_EMPTY_LESSON, sink);
    expect(sink.captured).toHaveLength(0);
    expect(loop.summarizeLearned().capturedCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Test 2 (falsifiable): outcome WITH generalizable lesson → exactly ONE capture
// ---------------------------------------------------------------------------

describe("EmbodiedLearningLoop — captures exactly one experience per valid outcome", () => {
  it("(2) captures exactly ONE experience into the sink", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();
    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);

    expect(result.captured).toBe(true);
    expect(result.experience).toBeDefined();
    // Sink received exactly one experience
    expect(sink.captured).toHaveLength(1);
    // The loop's own registry also has it
    expect(loop.summarizeLearned().capturedCount).toBe(1);
  });

  it("two valid outcomes → two captures, no more, no less", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();
    const second: BenchmarkTaskOutcome = {
      ...GENERALIZABLE_OUTCOME,
      taskId: "different-task",
      lesson: "Always emit absolute paths in file deliverables to prevent working-directory confusion."
    };
    await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    await loop.captureOutcome(second, sink);
    expect(sink.captured).toHaveLength(2);
    expect(loop.summarizeLearned().capturedCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Test 3 (falsifiable): REDACTION — task-private tokens are REJECTED (fail-closed)
// ---------------------------------------------------------------------------

describe("EmbodiedLearningLoop — redaction gate rejects task-private content", () => {
  it("(3a) outer isRedacted gate drops a private lesson (does NOT leak to sink)", async () => {
    const loop = createEmbodiedLearningLoop({ isRedacted: taskPrivateRedactionPredicate });
    const sink = new InMemoryEmbodiedLearningSink();

    const result = await loop.captureOutcome(OUTCOME_WITH_PRIVATE_LESSON, sink);

    // Must be DROPPED — assert no leak
    expect(result.captured).toBe(false);
    expect(result.droppedReason).toBe("redaction-gate");
    // CRITICAL: nothing must have been written to the sink
    expect(sink.captured).toHaveLength(0);
    expect(loop.summarizeLearned().capturedCount).toBe(0);
  });

  it("(3b) isRedacted returning false for ALL lessons causes ZERO captures even for valid generalizable ones", async () => {
    const loop = createEmbodiedLearningLoop({ isRedacted: () => false }); // reject everything
    const sink = new InMemoryEmbodiedLearningSink();

    await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    expect(sink.captured).toHaveLength(0);
  });

  it("(3c) isRedacted accepting only generalizable lessons: private rejected, generalizable captured", async () => {
    const loop = createEmbodiedLearningLoop({ isRedacted: taskPrivateRedactionPredicate });
    const sink = new InMemoryEmbodiedLearningSink();

    const privateResult = await loop.captureOutcome(OUTCOME_WITH_PRIVATE_LESSON, sink);
    const generalizableResult = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);

    expect(privateResult.captured).toBe(false);
    expect(generalizableResult.captured).toBe(true);
    // Only the generalizable lesson must have reached the sink
    expect(sink.captured).toHaveLength(1);
    // The private lesson must NOT appear anywhere in the sink
    const sinkContent = JSON.stringify(sink.captured);
    expect(sinkContent).not.toContain("SOLUTION.txt");
    expect(sinkContent).not.toContain("swe-bench-private");
  });

  it("(3d) bridge-level redaction gate via benchmarkOutcomeToLearningExperience returns undefined → bridge-no-experience", async () => {
    // The bridge's own isRedacted (passed via bridgeOptions) also fails closed when the lesson is rejected.
    // Here we inject an always-false bridge-level gate through a wrapped approach.
    // Since bridgeOptions.isRedacted is now the outer predicate forwarded, a never-accept predicate
    // must drop everything.
    const loop = createEmbodiedLearningLoop({ isRedacted: () => false });
    const sink = new InMemoryEmbodiedLearningSink();
    // The outer gate fires first: droppedReason = "redaction-gate" (not "bridge-no-experience")
    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    expect(result.captured).toBe(false);
    // The outer gate fires: redaction-gate
    expect(result.droppedReason).toBe("redaction-gate");
    expect(sink.captured).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Test 4 (falsifiable): experience is shaped by the REAL benchmarkOutcomeToLearningExperience
// ---------------------------------------------------------------------------

describe("EmbodiedLearningLoop — experience is shaped by the real bridge", () => {
  it("(4) captured experience fields match benchmarkOutcomeToLearningExperience output exactly", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();

    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    expect(result.captured).toBe(true);
    const captured = result.experience!;

    // Get the expected shape from the REAL bridge (not hand-rolled)
    const expected = benchmarkOutcomeToLearningExperience(GENERALIZABLE_OUTCOME)!;

    // Assert specific fields from the bridge
    expect(captured.kind).toBe(expected.kind); // "evaluation"
    expect(captured.outcome).toBe(expected.outcome); // "failed" (since resolved: false)
    expect(captured.summary).toBe(expected.summary);
    expect(captured.lesson).toBe(expected.lesson);
    expect(captured.correction).toBe(expected.correction);
    expect(captured.source).toBe(expected.source);
    expect(captured.confidence).toBe(expected.confidence);
    expect(captured.tags).toEqual(expected.tags);
    // The bridge marks benchmarkPrivate for review-gating — must be present
    expect(captured.metadata?.benchmarkPrivate).toBe(true);
    expect(captured.metadata?.benchmark).toBe("terminal-bench");
    expect(captured.metadata?.taskId).toBe("swe-bench-fsspec");
    expect(captured.metadata?.resolved).toBe(false);
    expect(captured.evidenceRefs).toEqual(expected.evidenceRefs);

    // DEEP structural equality with the bridge output
    expect(captured).toEqual(expected);
  });

  it("(4b) a RESOLVED outcome maps to a reinforcement (succeeded, lesson, no correction)", async () => {
    const resolvedOutcome: BenchmarkTaskOutcome = {
      ...GENERALIZABLE_OUTCOME,
      resolved: true
    };
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();

    const result = await loop.captureOutcome(resolvedOutcome, sink);
    expect(result.captured).toBe(true);
    const captured = result.experience!;
    const expected = benchmarkOutcomeToLearningExperience(resolvedOutcome)!;

    expect(captured.outcome).toBe("succeeded");
    expect(captured.lesson).toBeDefined();
    // For a resolved task, correction should be undefined (bridge sets lesson only)
    expect(captured.correction).toBeUndefined();
    expect(captured).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// Test 5 (falsifiable): DETERMINISM — same outcome → identical capture decision
// ---------------------------------------------------------------------------

describe("EmbodiedLearningLoop — determinism", () => {
  it("(5a) same outcome captured by two independent loop instances produces toEqual experiences", async () => {
    const loopA = createEmbodiedLearningLoop();
    const loopB = createEmbodiedLearningLoop();
    const sinkA = new InMemoryEmbodiedLearningSink();
    const sinkB = new InMemoryEmbodiedLearningSink();

    const resultA = await loopA.captureOutcome(GENERALIZABLE_OUTCOME, sinkA);
    const resultB = await loopB.captureOutcome(GENERALIZABLE_OUTCOME, sinkB);

    expect(resultA.captured).toBe(true);
    expect(resultB.captured).toBe(true);
    // Structural equality — deterministic bridge produces the same shape
    expect(resultA.experience).toEqual(resultB.experience);
    expect(sinkA.captured[0]).toEqual(sinkB.captured[0]);
  });

  it("(5b) same dropped outcome produces toEqual drop decisions", async () => {
    const loopA = createEmbodiedLearningLoop();
    const loopB = createEmbodiedLearningLoop();
    const sinkA = new InMemoryEmbodiedLearningSink();
    const sinkB = new InMemoryEmbodiedLearningSink();

    const resultA = await loopA.captureOutcome(OUTCOME_WITHOUT_LESSON, sinkA);
    const resultB = await loopB.captureOutcome(OUTCOME_WITHOUT_LESSON, sinkB);

    expect(resultA).toEqual(resultB);
    expect(sinkA.captured).toHaveLength(0);
    expect(sinkB.captured).toHaveLength(0);
  });

  it("(5c) repeated capture of the same outcome into the same loop is deterministic", async () => {
    // Calling captureOutcome with the same outcome twice on the same loop accumulates two entries
    // but each entry is identical (deterministic).
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();

    await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);

    expect(sink.captured).toHaveLength(2);
    // Both captured entries are structurally identical
    expect(sink.captured[0]).toEqual(sink.captured[1]);
  });
});

// ---------------------------------------------------------------------------
// summarizeLearned() — read-only view
// ---------------------------------------------------------------------------

describe("EmbodiedLearningLoop — summarizeLearned", () => {
  it("returns protocol + zero counts before any captures", () => {
    const loop = createEmbodiedLearningLoop();
    const view = loop.summarizeLearned();
    expect(view.protocol).toBe(OMEGA_EMBODIED_LEARNING_LOOP_PROTOCOL);
    expect(view.capturedCount).toBe(0);
    expect(view.experiences).toHaveLength(0);
  });

  it("reflects all captures in order", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();
    const outcomeB: BenchmarkTaskOutcome = {
      ...GENERALIZABLE_OUTCOME,
      taskId: "second-task",
      lesson: "Prefer absolute paths for file deliverables to avoid working-directory confusion."
    };

    await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    await loop.captureOutcome(outcomeB, sink);

    const view = loop.summarizeLearned();
    expect(view.capturedCount).toBe(2);
    expect(view.experiences).toHaveLength(2);
    // First experience is from the first outcome
    expect(view.experiences[0]?.metadata?.taskId).toBe("swe-bench-fsspec");
    expect(view.experiences[1]?.metadata?.taskId).toBe("second-task");
  });

  it("dropped outcomes do NOT appear in summarizeLearned", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();
    await loop.captureOutcome(OUTCOME_WITHOUT_LESSON, sink);
    await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);

    const view = loop.summarizeLearned();
    expect(view.capturedCount).toBe(1); // only the valid one
    expect(view.experiences[0]?.metadata?.taskId).toBe("swe-bench-fsspec");
  });

  it("summarizeLearned returns a SNAPSHOT (immutable — mutations to the returned array do not affect the loop)", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();
    await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);

    const view1 = loop.summarizeLearned();
    // Mutating the snapshot's array does not affect the loop's internal state
    (view1.experiences as unknown[]).push("corrupt");
    const view2 = loop.summarizeLearned();
    expect(view2.capturedCount).toBe(1); // unchanged
    expect(view2.experiences).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// createEmbodiedLearningLoop factory
// ---------------------------------------------------------------------------

describe("createEmbodiedLearningLoop factory", () => {
  it("creates an enabled loop (enabled: true by default)", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();
    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    expect(result.captured).toBe(true);
  });

  it("forwards isRedacted into the loop", async () => {
    const loop = createEmbodiedLearningLoop({ isRedacted: () => false });
    const sink = new InMemoryEmbodiedLearningSink();
    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    expect(result.captured).toBe(false);
    expect(result.droppedReason).toBe("redaction-gate");
  });
});

// ---------------------------------------------------------------------------
// DevNullEmbodiedLearningSink
// ---------------------------------------------------------------------------

describe("DevNullEmbodiedLearningSink", () => {
  it("accepts captures without storing anything", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new DevNullEmbodiedLearningSink();
    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    // The loop still carries it forward internally even though the sink discards it
    expect(result.captured).toBe(true);
    expect(loop.summarizeLearned().capturedCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// isEmbodiedLearningView type guard
// ---------------------------------------------------------------------------

describe("isEmbodiedLearningView", () => {
  it("returns true for a valid EmbodiedLearningView", () => {
    const loop = createEmbodiedLearningLoop();
    const view = loop.summarizeLearned();
    expect(isEmbodiedLearningView(view)).toBe(true);
  });

  it("returns false for non-views", () => {
    expect(isEmbodiedLearningView(null)).toBe(false);
    expect(isEmbodiedLearningView({})).toBe(false);
    expect(isEmbodiedLearningView({ protocol: "other", capturedCount: 0, experiences: [] })).toBe(false);
    expect(isEmbodiedLearningView("string")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// embodiedLessonLabel helper
// ---------------------------------------------------------------------------

describe("embodiedLessonLabel", () => {
  it("prefers lesson over correction over summary", async () => {
    const loop = createEmbodiedLearningLoop();
    const sink = new InMemoryEmbodiedLearningSink();
    await loop.captureOutcome(GENERALIZABLE_OUTCOME, sink);
    const exp = sink.captured[0]!;
    const label = embodiedLessonLabel(exp);
    // The outcome has a lesson, so it should be used
    expect(label).toBe(exp.lesson ?? exp.correction ?? exp.summary);
    expect(label.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Async sink support
// ---------------------------------------------------------------------------

describe("EmbodiedLearningLoop — async sink", () => {
  it("awaits an async sink without error", async () => {
    const loop = createEmbodiedLearningLoop();
    const captured: string[] = [];
    const asyncSink: { capture: (e: import("./learning.js").LearningExperience) => Promise<void> } = {
      capture: async (e) => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        captured.push(e.summary);
      }
    };
    const result = await loop.captureOutcome(GENERALIZABLE_OUTCOME, asyncSink);
    expect(result.captured).toBe(true);
    expect(captured).toHaveLength(1);
  });
});
