import { afterEach, describe, expect, it, vi } from "vitest";
import { runSocietyTree, createMockDecompositionProvider, type Charter } from "./society-tree.js";

const candidates = [
  { id: "researcher", name: "Researcher", capabilities: "research inspect" },
  { id: "implementer", name: "Implementer", capabilities: "implement" },
  { id: "critic", name: "Critic", capabilities: "review" },
];
const charter: Charter = {
  goal: "Review the workspace", successCriteria: ["Evidence is complete and verified"],
  budget: { steps: 5, depthRemaining: 2 }, authorityScope: ["inspect"],
};
const decompositionProvider = createMockDecompositionProvider([
  { id: "inspect", objective: "Inspect evidence", role: "researcher", dependsOn: [], successCriterion: "Evidence inspected" },
]);

afterEach(() => vi.useRealTimers());

describe("society tree shared wall deadline", () => {
  it("does not treat a zero total wall allowance as permission to grow a help society", async () => {
    let calls = 0;
    const result = await runSocietyTree(charter, candidates, { quorum: 1 }, {
      runtimeOptions: { termination: { maxWallClockMs: 0 }, decompositionProvider,
        workerExecutor: async () => { calls++; return "must not run"; } },
    });
    expect(calls).toBe(0);
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toContain("maxWallClockMs:0");
    expect(result.events.some((event) => event.metadata?.["trigger"] === "grow-on-struggle")).toBe(false);
  });

  it("preserves an admission guard configured on the underlying flat runtime", async () => {
    let calls = 0;
    const result = await runSocietyTree(charter, candidates, { quorum: 1 }, {
      runtimeOptions: { getWorkBlockReason: () => "host_allowance_exhausted", decompositionProvider,
        workerExecutor: async () => { calls++; return "must not run"; } },
    });
    expect(calls).toBe(0);
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toContain("host_allowance_exhausted");
  });

  it("allows a completed answer that spent its exact allowance and preserves caller cancellation", async () => {
    let remaining = 2;
    const completed = await runSocietyTree({ ...charter, budget: { steps: 5, depthRemaining: 0 } }, candidates, { quorum: 1 }, {
      getWorkBlockReason: () => remaining > 0 ? undefined : "tool_budget_exhausted",
      runtimeOptions: { decompositionProvider: createMockDecompositionProvider([
        { id: "inspect", objective: "Inspect", role: "researcher", dependsOn: [], successCriterion: "Evidence inspected" },
        { id: "review", objective: "Review", role: "critic", dependsOn: ["inspect"], successCriterion: "Evidence reviewed" },
      ]), workerExecutor: async () => {
        remaining--;
        return "Evidence inspected and complete.";
      } },
    });
    expect(completed.rootResult.succeeded).toBe(true);

    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const terminals: string[] = [];
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, {
      signal: controller.signal,
      afterNode: (event) => { terminals.push(event.outcome); },
      runtimeOptions: { decompositionProvider, workerExecutor: async (input) => {
        started();
        return new Promise<string>((resolve) => input.signal?.addEventListener("abort", () => resolve(""), { once: true }));
      } },
    });
    await ready;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(terminals).toContain("canceled");
  });

  it("does not turn a failed durable member-start append into a deadline result", async () => {
    let now = 0;
    const failure = new Error("durable start append rejected");
    await expect(runSocietyTree(charter, candidates, { quorum: 1 }, {
      clock: () => now,
      beforeMemberTask: () => { now = 60_000; throw failure; },
      runtimeOptions: { decompositionProvider, workerExecutor: async () => "must not execute" },
    })).rejects.toBe(failure);
  });

  it("does not grant a parent or repair team a fresh 60s after its child used the deadline", async () => {
    let now = 0;
    const workers: string[] = [];
    const result = await runSocietyTree(charter, candidates, { quorum: 1 }, {
      clock: () => now,
      // The 60 s budget is set here: with a worker, the tree's default is 30 minutes.
      maxWallClockMs: 60_000,
      initialSubSocietyCharters: [{ ...charter, goal: "Child inspection", budget: { steps: 3, depthRemaining: 1 } }],
      runtimeOptions: {
        decompositionProvider,
        workerExecutor: async (input) => {
          workers.push(input.societyId);
          now = 60_000;
          return "Evidence inspected, but the full criteria are not yet verified.";
        },
      },
    });
    expect(workers).toHaveLength(1);
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toContain("maxWallClockMs:60000");
    expect(result.rootResult.runResult.dispatchedSubtasks).toEqual([]);
    expect(result.events.some((event) => event.metadata?.["trigger"] === "grow-on-struggle")).toBe(false);
    expect(result.rootNode.charter.successCriteria).toEqual(charter.successCriteria);
  });

  it("aborts stalled decomposition at the shared deadline before any member starts", async () => {
    vi.useFakeTimers();
    let providerSignal: AbortSignal | undefined;
    const provider = {
      id: "stalled-decomposer", supports: ["text" as const],
      generate: async (request: { signal?: AbortSignal }) => {
        providerSignal = request.signal;
        return new Promise<never>(() => {});
      },
    };
    const pending = runSocietyTree(charter, candidates, { quorum: 1 }, {
      runtimeOptions: { decompositionProvider: provider, placeholderWorkers: true },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;
    expect(providerSignal?.aborted).toBe(true);
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootResult.terminationReason).toContain("maxWallClockMs:60000");
    expect(result.events.some((event) => event.metadata?.["memberId"] !== undefined)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
