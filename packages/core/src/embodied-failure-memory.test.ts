/**
 * embodied-failure-memory.test.ts
 *
 * Falsifiable tests for the failure-memory distiller (omega-embodied-failure-memory/v0).
 *
 * The distiller turns a tool/command OUTCOME into a STRUCTURED lesson for
 * EmbodiedMemoryLoop.remember. Claims under test (each asserts the VALUE the
 * claim is about, never a tautology):
 *
 *   1. POSITIVE/failure  – a failed result yields a HIGH-importance NEGATIVE
 *                          lesson NAMING the command + the error.
 *   2. POSITIVE/success  – a successful result yields a POSITIVE lesson naming
 *                          the command + goal.
 *   3. ORDERING          – importance(failure) > importance(success), asserting
 *                          BOTH literal values AND the inequality, so the
 *                          "failures survive decay" claim is grounded.
 *   4. DECAY SURVIVAL    – fed through the REAL memory backend's decay, the
 *                          failure lesson retains strictly more strength than
 *                          the success lesson (composition proof, not a literal).
 *   5. DETERMINISM       – same input (fixed clock) ⇒ byte-identical lesson.
 *   6. NEGATIVE          – a trivial/empty success yields NO lesson (no junk);
 *                          and a failure with no nameable signal also yields none.
 *   7. SEQUENCE          – lessonsFromToolResults drops trivial results and keeps
 *                          order; emitted lessons are accepted by the REAL
 *                          EmbodiedMemoryLoop.remember and recalled.
 */

import { describe, expect, it } from "vitest";
import {
  failureMemoryFromToolResult,
  lessonsFromToolResults,
  FAILURE_LESSON_IMPORTANCE,
  SUCCESS_LESSON_IMPORTANCE,
  OMEGA_EMBODIED_FAILURE_MEMORY_PROTOCOL,
  type FailureMemoryContext
} from "./embodied-failure-memory.js";
import type { ToolResult } from "./types.js";
import { EmbodiedMemoryLoop } from "./embodied-memory-loop.js";
import { Bm25MemoryBackend } from "@omega/memory/machinery";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function failed(overrides: Partial<ToolResult> = {}): ToolResult {
  return {
    id: "call-1",
    name: "shell",
    ok: false,
    content: "",
    error: "pip: command not found",
    ...overrides
  };
}

function ok(overrides: Partial<ToolResult> = {}): ToolResult {
  return {
    id: "call-2",
    name: "shell",
    ok: true,
    content: "Successfully installed numpy-2.0",
    ...overrides
  };
}

const FIXED_NOW = () => 1_700_000_000_000; // deterministic clock

// ---------------------------------------------------------------------------
// 1. Failure ⇒ high-importance negative lesson naming command + error
// ---------------------------------------------------------------------------

describe("failureMemoryFromToolResult — failure", () => {
  it("names the command and the error in a high-importance negative lesson", () => {
    const ctx: FailureMemoryContext = {
      goal: "install python deps",
      command: "pip install numpy"
    };
    const lesson = failureMemoryFromToolResult(failed(), ctx);

    expect(lesson).toBeDefined();
    const l = lesson!;

    // Names the command and the actual error verbatim (the load-bearing content).
    expect(l.content).toContain("pip install numpy");
    expect(l.content).toContain("pip: command not found");
    // Marked as something to avoid.
    expect(l.content).toContain("AVOID");

    // High importance — the literal value the survival claim depends on.
    expect(l.importance).toBe(FAILURE_LESSON_IMPORTANCE);
    expect(l.importance).toBe(0.9);

    // Tagged as a failure + a command tag so the index can cluster it.
    expect(l.tags).toContain("failure");
    expect(l.tags).toContain("cmd:pip");

    // Structured provenance carried verbatim.
    expect(l.metadata.protocol).toBe(OMEGA_EMBODIED_FAILURE_MEMORY_PROTOCOL);
    expect(l.metadata.polarity).toBe("failure");
    expect(l.metadata.command).toBe("pip install numpy");
    expect(l.metadata.error).toBe("pip: command not found");
    expect(l.metadata.toolCallId).toBe("call-1");
  });

  it("falls back to the tool name when no explicit command is given", () => {
    const lesson = failureMemoryFromToolResult(
      failed({ name: "browser.navigate", error: "timeout" })
    );
    expect(lesson).toBeDefined();
    expect(lesson!.content).toContain("browser.navigate");
    expect(lesson!.content).toContain("timeout");
  });

  it("uses the result content as the error when no error field is present", () => {
    const lesson = failureMemoryFromToolResult(
      failed({ error: undefined, content: "exit code 127" })
    );
    expect(lesson).toBeDefined();
    expect(lesson!.content).toContain("exit code 127");
    expect(lesson!.metadata.error).toBe("exit code 127");
  });
});

// ---------------------------------------------------------------------------
// 2. Success ⇒ positive lesson naming command + goal
// ---------------------------------------------------------------------------

describe("failureMemoryFromToolResult — success", () => {
  it("yields a positive lesson naming the command and goal", () => {
    const lesson = failureMemoryFromToolResult(ok(), {
      command: "pip install numpy",
      goal: "install python deps"
    });
    expect(lesson).toBeDefined();
    const l = lesson!;

    expect(l.content).toContain("SUCCEEDED");
    expect(l.content).toContain("pip install numpy");
    expect(l.content).toContain("install python deps");

    expect(l.importance).toBe(SUCCESS_LESSON_IMPORTANCE);
    expect(l.importance).toBe(0.55);

    expect(l.tags).toContain("success");
    expect(l.tags).toContain("cmd:pip");
    expect(l.metadata.polarity).toBe("success");
    expect(l.metadata.outcome).toContain("numpy-2.0");
  });
});

// ---------------------------------------------------------------------------
// 3. Importance ordering: failure > success (literal + inequality)
// ---------------------------------------------------------------------------

describe("importance ordering", () => {
  it("assigns failures strictly higher importance than successes", () => {
    const fail = failureMemoryFromToolResult(failed(), { command: "pip install x" })!;
    const good = failureMemoryFromToolResult(ok(), { command: "pip install x" })!;

    // Assert the inequality the survival claim is about...
    expect(fail.importance).toBeGreaterThan(good.importance);
    // ...and pin the exact values so a later refactor that flips them FAILS.
    expect(fail.importance).toBe(0.9);
    expect(good.importance).toBe(0.55);
    expect(FAILURE_LESSON_IMPORTANCE).toBeGreaterThan(SUCCESS_LESSON_IMPORTANCE);
  });
});

// ---------------------------------------------------------------------------
// 4. Decay survival through the REAL backend (composition proof)
// ---------------------------------------------------------------------------

describe("decay survival (composed with the real memory backend)", () => {
  it("keeps the failure lesson strictly stronger than the success lesson after decay", async () => {
    // Two lessons distilled from real outcomes...
    const failLesson = failureMemoryFromToolResult(failed(), { command: "pip install x" })!;
    const okLesson = failureMemoryFromToolResult(ok(), { command: "pip install y" })!;

    // ...written to the REAL backend (we compose, we do not reimplement decay).
    const backend = new Bm25MemoryBackend();
    const failRec = await backend.store({
      content: failLesson.content,
      tags: failLesson.tags,
      importance: failLesson.importance
    });
    const okRec = await backend.store({
      content: okLesson.content,
      tags: okLesson.tags,
      importance: okLesson.importance
    });

    // Run the forgetting curve identically over both.
    await backend.decay();
    await backend.decay();

    // Read the decayed strength back out of the backend via a query that hits both
    // ("pip install" is shared by both lesson bodies). strength is the pure decayed
    // factor, comparable across the two records.
    const hits = await backend.retrieve("pip install", 10);
    const failHit = hits.find((h) => h.id === failRec.id);
    const okHit = hits.find((h) => h.id === okRec.id);
    expect(failHit).toBeDefined();
    expect(okHit).toBeDefined();

    const failStrength = failHit!.breakdown.strength ?? 0;
    const okStrength = okHit!.breakdown.strength ?? 0;

    // The higher-importance failure lesson retains MORE strength → survives decay.
    expect(failStrength).toBeGreaterThan(okStrength);
  });
});

// ---------------------------------------------------------------------------
// 5. Determinism
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("produces byte-identical lessons for identical inputs (fixed clock)", () => {
    const ctx: FailureMemoryContext = {
      command: "pip install numpy",
      goal: "deps",
      tags: ["task-7"],
      now: FIXED_NOW
    };
    const a = failureMemoryFromToolResult(failed(), ctx);
    const b = failureMemoryFromToolResult(failed(), ctx);
    expect(a).toEqual(b);
    // The injected clock stamps a stable createdAt.
    expect(a!.createdAt).toBe(new Date(FIXED_NOW()).toISOString());
  });

  it("omits createdAt entirely when no clock is injected (deterministic + timestamp-free)", () => {
    const lesson = failureMemoryFromToolResult(failed(), { command: "pip install x" });
    expect(lesson).toBeDefined();
    expect(lesson!.createdAt).toBeUndefined();
    expect("createdAt" in lesson!).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. NEGATIVE: trivial/empty results yield no lesson
// ---------------------------------------------------------------------------

describe("negative — no junk", () => {
  it("yields NO lesson for a trivial empty success with no command", () => {
    const trivial = failureMemoryFromToolResult({
      id: "n1",
      name: "noop",
      ok: true,
      content: ""
    });
    expect(trivial).toBeUndefined();
  });

  it("yields NO lesson for a success with null content and no artifacts/command", () => {
    expect(
      failureMemoryFromToolResult({ id: "n2", name: "ping", ok: true, content: null })
    ).toBeUndefined();
    expect(
      failureMemoryFromToolResult({ id: "n3", name: "ping", ok: true, content: {} })
    ).toBeUndefined();
    expect(
      failureMemoryFromToolResult({ id: "n4", name: "ping", ok: true, content: [] })
    ).toBeUndefined();
  });

  it("yields NO lesson for a failure that names nothing (no command, no error, empty content)", () => {
    const lesson = failureMemoryFromToolResult({
      id: "n5",
      name: "",
      ok: false,
      content: "",
      error: ""
    });
    expect(lesson).toBeUndefined();
  });

  it("DOES yield a lesson for a success that produced an artifact (an artifact is signal)", () => {
    const lesson = failureMemoryFromToolResult({
      id: "a1",
      name: "screenshot",
      ok: true,
      content: "",
      artifacts: [{ id: "art-1", kind: "image" }]
    });
    // Guards against a too-aggressive triviality gate swallowing real signal.
    expect(lesson).toBeDefined();
    expect(lesson!.tags).toContain("success");
  });
});

// ---------------------------------------------------------------------------
// 7. SEQUENCE helper + composes with the REAL EmbodiedMemoryLoop.remember
// ---------------------------------------------------------------------------

describe("lessonsFromToolResults", () => {
  it("drops trivial results, keeps order, and tags polarity per result", () => {
    const results: ToolResult[] = [
      failed({ id: "r1", error: "boom A", content: "" }),
      { id: "r2", name: "noop", ok: true, content: "" }, // trivial → dropped
      ok({ id: "r3", content: "built ok" })
    ];
    const lessons = lessonsFromToolResults(results, { command: "make" });

    expect(lessons.length).toBe(2);
    expect(lessons[0]!.tags).toContain("failure");
    expect(lessons[0]!.content).toContain("boom A");
    expect(lessons[1]!.tags).toContain("success");
  });

  it("supports a per-result context resolver", () => {
    const results: ToolResult[] = [failed({ id: "r1" }), ok({ id: "r2" })];
    const lessons = lessonsFromToolResults(results, (_r, i) => ({
      command: i === 0 ? "cmd-zero" : "cmd-one"
    }));
    expect(lessons[0]!.content).toContain("cmd-zero");
    expect(lessons[1]!.content).toContain("cmd-one");
  });

  it("emitted lessons are accepted by EmbodiedMemoryLoop.remember and recalled", async () => {
    const loop = new EmbodiedMemoryLoop();
    const lessons = lessonsFromToolResults(
      [failed({ error: "pip: command not found" }), ok({ content: "installed numpy" })],
      { command: "pip install numpy", goal: "install deps" }
    );
    expect(lessons.length).toBe(2);

    // The distiller output is EXACTLY a valid remember() input (the composition claim).
    for (const lesson of lessons) {
      const receipt = await loop.remember(lesson);
      expect(receipt.phase).toBe("remember");
    }

    // The failure lesson surfaces on a related recall so the agent can avoid it.
    const context = await loop.recall("pip install numpy", 5);
    expect(context).toContain("pip install numpy");
    expect(context.toLowerCase()).toContain("avoid");
  });
});
