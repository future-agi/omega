// TEST-FIRST: deterministic providers/executors only. These assertions require configured sink writes,
// not the interaction trace returned by runSociety. Execution belongs on the cloud test machine.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, createSocietyPhaseTiming, runSociety, type SocietyRuntimeOptions } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { TraceEvent, TraceSink } from "./types.js";

const candidates = [
  { id: "alpha", name: "Alpha", capabilities: "research planning" },
  { id: "beta", name: "Beta", capabilities: "implement code" },
  { id: "gamma", name: "Gamma", capabilities: "test review" },
];
const parts = [
  { id: "p1", objective: "Write the parser", role: "implement", dependsOn: [], successCriterion: "parser ready" },
  { id: "p2", objective: "Write the formatter", role: "implement", dependsOn: [], successCriterion: "formatter ready" },
  { id: "p3", objective: "Review both", role: "review", dependsOn: ["p1", "p2"], successCriterion: "review ready" },
];
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function options(extra: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: [
      { name: "researcher", description: "research planning", required: true },
      { name: "implementer", description: "implement code", required: true },
      { name: "critic", description: "test review", required: true },
    ],
    emergenceProvider: createMockEmergenceProvider(), decompositionProvider: createMockDecompositionProvider(parts),
    checkQuotedCriteria: false, maxConcurrentSubtasks: 2, workerExecutor: async () => "done",
    termination: { maxRounds: 10, maxSubtaskRuns: 20, maxMessages: 200, maxWallClockMs: 60_000, perSubtaskMs: 15_000 },
    ...extra,
  };
}
function recording() {
  const events: TraceEvent[] = [];
  const sink: TraceSink = { record: vi.fn((event: TraceEvent) => { events.push(event); }) };
  return { events, sink };
}
const phases = (events: TraceEvent[], phase?: string) => events.filter((e) => e.data.type === "society.phase" && (phase === undefined || e.data.phase === phase));
function paired(events: TraceEvent[]) {
  const starts = phases(events).filter((e) => e.data.boundary === "started");
  expect(starts.length).toBeGreaterThan(0);
  for (const start of starts) {
    const ends = phases(events).filter((e) => e.data.phaseId === start.data.phaseId && e.data.boundary === "finished");
    expect(ends).toHaveLength(1);
    const end = ends[0]!;
    expect(end.data.attempt).toBe(start.data.attempt);
    expect(end.data.societyId).toBe(start.data.societyId);
    expect(Number(end.data.monotonicMs)).toBeGreaterThanOrEqual(Number(start.data.monotonicMs));
    expect(end.data.elapsedMs).toBe(Number(end.data.monotonicMs) - Number(start.data.monotonicMs));
    expect(events.indexOf(end)).toBeGreaterThan(events.indexOf(start));
    expect(["success", "failure", "abort"]).toContain(end.data.outcome);
  }
}

describe("society phase sink", () => {
  it("pairs live phases around parallel work, both waves, copy/merge/cleanup, sequential fixes and reintegration", async () => {
    const root = mkdtempSync(join(tmpdir(), "society-phase-")); roots.push(root);
    const { events, sink } = recording();
    let open = 0, peak = 0, checks = 0;
    let release!: () => void;
    const together = new Promise<void>((done) => { release = done; });
    const result = await runSociety("PRIVATE GOAL", candidates, { societyId: "phases" }, options({
      phaseTrace: { sink, runId: "phase-run" }, workDirectory: root,
      workerExecutor: async (input) => {
        if (input.subtaskId !== "p3" && input.context.fixRound === undefined) {
          open++; peak = Math.max(peak, open); if (open === 2) release(); await together; open--;
        }
        writeFileSync(join(input.context.workDirectory!, `${input.subtaskId}.txt`), "private artifact");
        return "done";
      },
      integratorMode: "rewrite",
      integrate: async () => "integrated private text",
      completionCheck: () => ++checks === 1 ? { passed: false, failedSubtaskIds: ["p1", "p2"], reason: "PRIVATE CHECK" } : { passed: true },
    }));
    expect(result.status).toBe("completed"); expect(peak).toBe(2); expect(sink.record).toHaveBeenCalled(); paired(events);
    expect(phases(events, "wave").filter((e) => e.data.boundary === "started").map((e) => e.data.waveIndex)).toEqual([0, 1]);
    for (const phase of ["formation", "copy", "merge", "cleanup", "execution"]) expect(phases(events, phase).length).toBeGreaterThanOrEqual(2);
    for (const phase of ["integrator", "completion-check"]) {
      expect(phases(events, phase).filter((e) => e.data.boundary === "started").map((e) => e.data.attempt)).toEqual([1, 2]);
    }
    const memberStarts = phases(events, "member").filter((e) => e.data.boundary === "started");
    expect(memberStarts.filter((e) => e.data.partId === "p1").map((e) => e.data.attempt)).toEqual([1, 2]);
    expect(memberStarts.every((e) => typeof e.data.memberId === "string" && e.runId === "phase-run")).toBe(true);
    const fixes = phases(events, "fix");
    expect(fixes.map((e) => [e.data.partId, e.data.boundary])).toEqual([["p1", "started"], ["p1", "finished"], ["p2", "started"], ["p2", "finished"]]);
    const firstCheckEnd = phases(events, "completion-check").find((e) => e.data.boundary === "finished")!;
    expect(firstCheckEnd.data.outcome).toBe("failure");
    expect(events.indexOf(fixes[0]!)).toBeGreaterThan(events.indexOf(firstCheckEnd));
    const copyEnd = phases(events, "copy").find((e) => e.data.boundary === "finished")!;
    expect(events.indexOf(memberStarts[0]!)).toBeGreaterThan(events.indexOf(copyEnd));
    expect(phases(events, "execution").at(-1)?.data.outcome).toBe("success");
    const serialized = JSON.stringify(phases(events));
    for (const secret of ["PRIVATE GOAL", "private artifact", "integrated private text", "PRIVATE CHECK", "costUsd"]) expect(serialized).not.toContain(secret);
  });

  it("emits failure for a failed check and abort for cancellation without changing the rejection", async () => {
    const failed = recording();
    const result = await runSociety("goal", candidates, { societyId: "failed" }, options({ phaseTrace: { sink: failed.sink }, completionCheck: () => ({ passed: false }) }));
    expect(result.status).not.toBe("completed"); paired(failed.events);
    expect(phases(failed.events, "execution").at(-1)?.data.outcome).toBe("failure");
    const canceled = recording(), controller = new AbortController();
    const reason = new Error("private cancellation"); reason.name = "AbortError";
    await expect(runSociety("goal", candidates, { societyId: "aborted" }, options({
      phaseTrace: { sink: canceled.sink }, signal: controller.signal, maxConcurrentSubtasks: 1,
      workerExecutor: async () => { controller.abort(reason); throw reason; },
    }))).rejects.toBe(reason);
    paired(canceled.events);
    expect(phases(canceled.events, "execution").at(-1)?.data.outcome).toBe("abort");
    expect(phases(canceled.events, "member").at(-1)?.data.outcome).toBe("abort");
    expect(JSON.stringify(canceled.events)).not.toContain(reason.message);
  });

  it("joins successful core model member phases to returned runtime ids without adding generic spans", async () => {
    const { workerExecutor: _executor, ...base } = options();
    const { events, sink } = recording();
    const result = await runSociety("goal", candidates, { societyId: "model-members" }, {
      ...base, phaseTrace: { sink }, checkExecutionClaims: false,
      workerProvider: { id: "phase-fake", supports: ["text"], billing: "free", async generate() { return { content: "done" }; } },
    });
    expect(result.status).toBe("completed"); paired(events);
    const ends = phases(events, "member").filter((event) => event.data.boundary === "finished");
    expect(ends).toHaveLength(3);
    expect(ends.every((event) => typeof event.data.runtimeRunId === "string" && typeof event.data.runtimeTraceId === "string")).toBe(true);
    expect(events.every((event) => event.kind === "agent.society.decision")).toBe(true);
  });

  it.each(["", " \n\t", "worker-error:p1:alpha:failed"])("does not label resolved model content %j successful", async (content) => {
    const { workerExecutor: _executor, ...base } = options();
    const { events, sink } = recording();
    await runSociety("goal", candidates, { societyId: "failed-model-members" }, {
      ...base, phaseTrace: { sink }, checkExecutionClaims: false,
      workerProvider: { id: "phase-fake", supports: ["text"], billing: "free", async generate() { return { content }; } },
    });
    paired(events);
    const ends = phases(events, "member").filter((event) => event.data.boundary === "finished");
    expect(ends.length).toBeGreaterThan(0);
    expect(ends.every((event) => event.data.outcome === "failure")).toBe(true);
    if (content.trim().length === 0) {
      // The inner run rejects without a RunOutput: neither runtime identifier may be fabricated.
      for (const event of ends) {
        expect(event.data).not.toHaveProperty("runtimeRunId");
        expect(event.data).not.toHaveProperty("runtimeTraceId");
      }
    } else {
      // A nonempty failure marker returns a real RunOutput, so both source identifiers are required.
      expect(ends.every((event) => typeof event.data.runtimeRunId === "string" && typeof event.data.runtimeTraceId === "string")).toBe(true);
    }
  });

  it("default-off and throwing/rejecting observers preserve work, status and output", async () => {
    const run = (sink?: TraceSink) => runSociety("goal", candidates, { societyId: "isolation" }, options(sink === undefined ? {} : { phaseTrace: { sink } }));
    const plain = await run();
    for (const sink of [{ record() { throw new Error("sink unavailable"); } }, { record: async () => { throw new Error("sink unavailable"); } }, { record: () => new Promise<void>(() => {}) }]) {
      const observed = await run(sink);
      expect([observed.status, observed.mergedArtifact, observed.totalAttempts]).toEqual([plain.status, plain.mergedArtifact, plain.totalAttempts]);
    }
  });

  it("uses monotonic time, distinct attempt/phase ids, idempotent closure and no wall-clock subtraction", () => {
    const { events, sink } = recording(); let tick = 100;
    vi.spyOn(performance, "now").mockImplementation(() => tick += 5);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    const timing = createSocietyPhaseTiming(sink, "society", "run");
    const first = timing.start("member", { partId: "p", memberId: "a" });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    first("failure"); first("success");
    expect(events[1]!.timestamp < events[0]!.timestamp).toBe(true);
    const retry = timing.start("member", { partId: "p", memberId: "b" });
    timing.close("abort"); retry("success");
    expect(events.map((e) => e.data.attempt)).toEqual([1, 1, 2, 2]);
    expect(phases(events).filter((e) => e.data.boundary === "finished").map((e) => e.data.elapsedMs)).toEqual([5, 5]);
    expect(events[0]!.data.phaseId).not.toBe(events[2]!.data.phaseId); paired(events);
    timing.start("member", { partId: "late" })("success"); expect(events).toHaveLength(4);
    createSocietyPhaseTiming(undefined, "off").start("formation")("success");
  });
});
