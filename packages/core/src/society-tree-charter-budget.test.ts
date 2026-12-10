import { describe, expect, it, vi } from "vitest";
import { runSocietyTree, createMockDecompositionProvider, type Charter } from "./society-tree.js";
import { createCapabilityScorerProvider } from "./society-default-bidder.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const candidates = [
  { id: "a", name: "A", capabilities: "research explore" },
  { id: "b", name: "B", capabilities: "implement" },
  { id: "c", name: "C", capabilities: "review" },
];
const charter: Charter = { goal: "Inspect independent evidence", successCriteria: ["done"],
  budget: { steps: 4, depthRemaining: 2 }, authorityScope: ["inspect"] };
const lanes = [
  { id: "inspect", objective: "Inspect evidence", role: "explore" as const, dependsOn: [], successCriterion: "inspected" },
  { id: "implement", objective: "Implement conclusion", role: "implement" as const, dependsOn: [], successCriterion: "implemented" },
  { id: "review", objective: "Review conclusion", role: "review" as const, dependsOn: ["inspect", "implement"], successCriterion: "reviewed" },
];

describe("runSocietyTree charter budget.steps", () => {
  it("honours steps: 0 by running no worker and growing no helper", async () => {
    const workerExecutor = vi.fn(async () => "must not run");
    const result = await runSocietyTree({ ...charter, budget: { steps: 0, depthRemaining: 2 } }, candidates, {}, {
      runtimeOptions: { decompositionProvider: createMockDecompositionProvider(lanes), workerExecutor },
    });
    expect(workerExecutor).not.toHaveBeenCalled();
    expect(result.rootResult.runResult.terminatedBy).toBe("maxSubtaskRuns:0");
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.rootNode.subSocieties).toEqual([]);
  });

  it.each([
    ["steps", { steps: -1, depthRemaining: 0 }],
    ["steps", { steps: 0.5, depthRemaining: 0 }],
    ["steps", { steps: Number.NaN, depthRemaining: 0 }],
    ["steps", { steps: Number.POSITIVE_INFINITY, depthRemaining: 0 }],
    ["tokens", { steps: 2, tokens: -5, depthRemaining: 0 }],
    ["tokens", { steps: 2, tokens: 1.5, depthRemaining: 0 }],
    ["depthRemaining", { steps: 2, depthRemaining: -1 }],
  ] as const)("rejects an invalid budget.%s before any provider work", async (field, budget) => {
    const generate = vi.fn(async () => ({ content: "must not run" }));
    await expect(runSocietyTree({ ...charter, budget }, candidates, {}, {
      runtimeOptions: { decompositionProvider: { id: "fake", supports: ["text"], generate }, placeholderWorkers: true },
    })).rejects.toThrow(new RegExp(`budget\\.${field} must be a non-negative safe integer`));
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects an invalid seeded charter budget before any provider work", async () => {
    const generate = vi.fn(async () => ({ content: "must not run" }));
    await expect(runSocietyTree(charter, candidates, {}, {
      initialSubSocietyCharters: [{ ...charter, budget: { steps: -2, depthRemaining: 1 } }],
      runtimeOptions: { decompositionProvider: { id: "fake", supports: ["text"], generate }, placeholderWorkers: true },
    })).rejects.toThrow(/budget\.steps must be a non-negative safe integer/);
    expect(generate).not.toHaveBeenCalled();
  });
});

/** A decomposition provider that reports a small, fixed usage so only worker calls move the budget. */
function countedDecomposition(subtasks: typeof lanes): ModelProvider {
  const inner = createMockDecompositionProvider(subtasks);
  return { ...inner, async generate(request: ModelRequest) {
    return { ...(await inner.generate(request)), usage: { totalTokens: 10 } };
  } };
}

/** Three independent lanes, so the run would make three worker calls without a budget. */
const independent = lanes.map((lane) => ({ ...lane, dependsOn: [] as string[] }));

describe("runSocietyTree charter budget.tokens", () => {
  it("stops the node once its token budget is spent: no further call starts and no subtask is dispatched", async () => {
    const generate = vi.fn(async () => ({ content: "lane work", usage: { totalTokens: 60 } }));
    const workerProvider: ModelProvider = { id: "worker", supports: ["text"], generate };
    const result = await runSocietyTree({ ...charter, budget: { steps: 10, tokens: 100, depthRemaining: 2 } }, candidates, {}, {
      runtimeOptions: { decompositionProvider: countedDecomposition(independent), workerProvider, emergenceProvider: createCapabilityScorerProvider(), maxPeerRounds: 0 },
    });
    // 10 (plan) + 60 + 60 = 130 >= 100 after the second worker call: the third lane never starts.
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result.rootResult.runResult.terminatedBy).toBe("tokens:100");
    expect(result.rootResult.terminationReason).toBe("terminated: tokens:100");
    expect(result.rootResult.succeeded).toBe(false);
    // A node that spent its budget does not grow a helper to spend more.
    expect(result.rootNode.subSocieties).toEqual([]);
  });

  it("refuses a model call that would start after the budget is spent", async () => {
    const generate = vi.fn(async () => ({ content: "lane work", usage: { totalTokens: 500 } }));
    const workerProvider: ModelProvider = { id: "worker", supports: ["text"], generate };
    const result = await runSocietyTree({ ...charter, budget: { steps: 10, tokens: 5, depthRemaining: 0 } }, candidates, {}, {
      runtimeOptions: { decompositionProvider: countedDecomposition(independent), workerProvider, emergenceProvider: createCapabilityScorerProvider(), maxPeerRounds: 0 },
    });
    // The plan call alone (10 tokens) spends the 5-token budget: no worker call starts.
    expect(generate).not.toHaveBeenCalled();
    expect(result.rootResult.runResult.terminatedBy).toBe("tokens:5");
  });

  it("leaves a node without budget.tokens unbounded", async () => {
    const generate = vi.fn(async () => ({ content: "lane work", usage: { totalTokens: 60 } }));
    const workerProvider: ModelProvider = { id: "worker", supports: ["text"], generate };
    const result = await runSocietyTree({ ...charter, budget: { steps: 10, depthRemaining: 0 } }, candidates, {}, {
      runtimeOptions: { decompositionProvider: countedDecomposition(independent), workerProvider, emergenceProvider: createCapabilityScorerProvider(), maxPeerRounds: 0 },
    });
    expect(generate).toHaveBeenCalledTimes(3);
    expect(result.rootResult.runResult.terminatedBy).toBeUndefined();
  });

  it("refuses budget.tokens with a workerExecutor, whose model calls the tree cannot count", async () => {
    const workerExecutor = vi.fn(async () => "lane work");
    await expect(runSocietyTree({ ...charter, budget: { steps: 10, tokens: 100, depthRemaining: 0 } }, candidates, {}, {
      runtimeOptions: { decompositionProvider: countedDecomposition(independent), workerExecutor },
    })).rejects.toThrow(/budget\.tokens cannot be enforced with a workerExecutor/);
    expect(workerExecutor).not.toHaveBeenCalled();
  });
});
