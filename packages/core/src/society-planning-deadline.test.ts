import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyRuntimeOptions, type SocietyRunResult } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider } from "./types.js";

const CANDIDATES = [{ id: "a", name: "A", capabilities: "research explore gather facts" }];
const ROLES = [{ name: "researcher", description: "research explore", required: true }];
const PLAN = createMockDecompositionProvider([
  { id: "facts", objective: "Gather source facts", role: "explore", dependsOn: [], successCriterion: "facts gathered" },
]);

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function stalledProvider(cooperative: boolean, response: ModelProvider = PLAN) {
  const gate = deferred();
  const signals: (AbortSignal | undefined)[] = [];
  const provider: ModelProvider = {
    id: "stalled-planning-provider",
    supports: ["text"],
    async generate(request) {
      signals.push(request.signal);
      let onAbort: (() => void) | undefined;
      try {
        if (cooperative && request.signal !== undefined) {
          const signal = request.signal;
          await new Promise<void>((resolve, reject) => {
            onAbort = () => reject(signal.reason);
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
            gate.promise.then(resolve);
          });
        } else {
          await gate.promise;
        }
        return await response.generate(request);
      } finally {
        if (onAbort !== undefined) request.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
  return { provider, signals, release: gate.release };
}

function start(overrides: SocietyRuntimeOptions = {}, includeRoles = true) {
  const workers: string[] = [];
  const state: { result?: SocietyRunResult; error?: unknown } = {};
  const done = runSociety("Gather source facts", CANDIDATES, { societyId: "planning-clock" }, {
    ...(includeRoles ? { roles: ROLES } : {}),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: PLAN,
    workerExecutor: async (input) => { workers.push(input.subtaskId); return "facts gathered"; },
    termination: { maxWallClockMs: 100, perSubtaskMs: 5_000 },
    ...overrides,
  }).then((result) => { state.result = result; }, (error: unknown) => { state.error = error; });
  return { state, done, workers };
}

function expectPlanningTimeout(run: ReturnType<typeof start>, limit: number) {
  expect(run.state.error).toBeUndefined();
  expect(run.state.result, "planning must settle at the whole-run deadline").toBeDefined();
  expect(run.state.result).toMatchObject({
    status: "failed", terminatedBy: `maxWallClockMs:${limit}`, mergedArtifact: "",
    totalAttempts: 0, dispatchedSubtasks: [], redelegatedSubtaskIds: [],
  });
  expect(run.workers).toEqual([]);
  expect(run.state.result!.orchestrationReceipt.status).toBe("blocked");
  expect(run.state.result!.trace.events.some((event) => event.kind === "agent.task.delegated")).toBe(false);
}

afterEach(() => { vi.useRealTimers(); });

describe("runSociety planning shares the whole-run wall clock", () => {
  it.each([true, false])("bounds a stalled planner (cooperative=%s) without a caller signal", async (cooperative) => {
    const stalled = stalledProvider(cooperative);
    const startedAt = Date.now();
    const run = start({ decompositionProvider: stalled.provider });
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        run.done.then(() => "settled"),
        new Promise<string>((resolve) => { guard = setTimeout(() => resolve("still-pending"), 250); }),
      ]);
      expect(outcome, "the base leaves decomposition pending beyond maxWallClockMs").toBe("settled");
      expect(Date.now() - startedAt).toBeLessThan(250);
      expectPlanningTimeout(run, 100);
      expect(stalled.signals).toHaveLength(1);
      expect(stalled.signals[0]?.aborted).toBe(true);
      expect(run.state.result!.formation?.source).toBe("caller");
      expect(run.state.result!.trace.events.some((event) => event.kind === "agent.society.formed")).toBe(true);
    } finally {
      if (guard !== undefined) clearTimeout(guard);
      stalled.release();
      await run.done;
    }
    // A provider that ignored cancellation can finish late, but no member may start afterward.
    await Promise.resolve();
    expect(run.workers).toEqual([]);
  });

  it.each([true, false])("bounds role proposal before formation (cooperative=%s)", async (cooperative) => {
    vi.useFakeTimers();
    const stalled = stalledProvider(cooperative);
    const run = start({ decompositionProvider: stalled.provider }, false);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expectPlanningTimeout(run, 100);
      expect(stalled.signals[0]?.aborted).toBe(true);
      expect(run.state.result!.formation).toBeUndefined();
      expect(run.state.result!.trace.events.some((event) => event.kind === "agent.society.formed")).toBe(false);
    } finally {
      stalled.release();
      await run.done;
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])("bounds formation without inventing membership (cooperative=%s)", async (cooperative) => {
    vi.useFakeTimers();
    const stalled = stalledProvider(cooperative, createMockEmergenceProvider());
    const run = start({ emergenceProvider: stalled.provider });
    try {
      await vi.advanceTimersByTimeAsync(100);
      expectPlanningTimeout(run, 100);
      expect(stalled.signals[0]?.aborted).toBe(true);
      expect(run.state.result!.formation?.source).toBe("caller");
      expect(run.state.result!.trace.events.some((event) => event.kind === "agent.society.formed")).toBe(false);
    } finally {
      stalled.release();
      await run.done;
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops queued callback bids and clears their pending bid timers", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    let calls = 0;
    const run = start({
      roles: Array.from({ length: 10 }, (_, index) => ({ name: `role-${index}`, description: "research" })),
      roleBiddingModel: async () => {
        calls += 1;
        await gate.promise;
        return { fitScore: 100, rationale: "research fit" };
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(99);
      expect(calls).toBe(8);
      await vi.advanceTimersByTimeAsync(1);
      expectPlanningTimeout(run, 100);
      expect(calls).toBe(8);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      gate.release();
      await run.done;
    }
    expect(calls).toBe(8);
  });

  it("does not restart the deadline when formation gives way to decomposition", async () => {
    vi.useFakeTimers();
    const bidder = createMockEmergenceProvider();
    const stalled = stalledProvider(false);
    const run = start({
      emergenceProvider: {
        ...bidder,
        async generate(request) {
          await new Promise((resolve) => setTimeout(resolve, 70));
          return bidder.generate(request);
        },
      },
      decompositionProvider: stalled.provider,
    });
    try {
      await vi.advanceTimersByTimeAsync(70);
      expect(stalled.signals).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(29);
      expect(run.state.result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expectPlanningTimeout(run, 100);
    } finally {
      stalled.release();
      await run.done;
    }
  });

  it("includes awaited plan review in the planning deadline", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const run = start({ reviewPlan: async () => { await gate.promise; return { decision: "approve" }; } });
    try {
      await vi.advanceTimersByTimeAsync(100);
      expectPlanningTimeout(run, 100);
    } finally {
      gate.release();
      await run.done;
    }
    expect(run.workers).toEqual([]);
  });

  it("bounds default-budget planning and reports the existing default diagnostic", async () => {
    vi.useFakeTimers();
    const stalled = stalledProvider(false);
    const run = start({ decompositionProvider: stalled.provider, termination: { perSubtaskMs: 5_000 } });
    try {
      await vi.advanceTimersByTimeAsync(1_800_000);
      expectPlanningTimeout(run, 1_800_000);
      expect(run.state.result!.terminationDiagnostics).toEqual([
        expect.objectContaining({ code: "termination-default", guard: "maxWallClockMs", limitMs: 1_800_000 }),
      ]);
    } finally {
      stalled.release();
      await run.done;
    }
  });

  it("keeps fast planning and worker results unchanged and clears its timer", async () => {
    vi.useFakeTimers();
    const immediate = start();
    await immediate.done;
    const delayed = start({
      decompositionProvider: {
        ...PLAN,
        async generate(request) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return PLAN.generate(request);
        },
      },
    });
    await vi.advanceTimersByTimeAsync(5);
    await delayed.done;
    const semantics = (result: SocietyRunResult | undefined) => ({
      status: result?.status, terminatedBy: result?.terminatedBy,
      mergedArtifact: result?.mergedArtifact, totalAttempts: result?.totalAttempts,
      formation: result?.formation, dispatchedSubtasks: result?.dispatchedSubtasks,
      subtaskExecution: result?.subtaskExecution,
      orchestrationStatus: result?.orchestrationReceipt.status,
    });
    expect(immediate.state.error).toBeUndefined();
    expect(delayed.state.error).toBeUndefined();
    expect(immediate.state.result?.status).toBe("completed");
    expect(semantics(delayed.state.result)).toEqual(semantics(immediate.state.result));
    expect(delayed.workers).toEqual(["facts"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the planning timer when review throws a non-deadline error", async () => {
    vi.useFakeTimers();
    const error = new Error("host review failed");
    const run = start({ reviewPlan: () => { throw error; } });
    await run.done;
    expect(run.state.error).toBe(error);
    expect(run.state.result).toBeUndefined();
    expect(run.workers).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves caller cancellation even if its reason resembles the deadline", async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const stalled = stalledProvider(true);
    const run = start({ decompositionProvider: stalled.provider, signal: parent.signal });
    try {
      await vi.advanceTimersByTimeAsync(10);
      parent.abort(new Error("maxWallClockMs:100"));
      await run.done;
      expect(run.state.result).toBeUndefined();
      expect(run.state.error).toMatchObject({ name: "AbortError", message: "maxWallClockMs:100" });
      expect(run.workers).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stalled.release();
      await run.done;
    }
  });
});
