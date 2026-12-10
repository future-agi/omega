/**
 * F-TREE-02 conformance (verified tree): `runVerifiedTaskTree` takes one budget for the whole tree (port calls,
 * reported tokens and nodes), charges every port call to its node and all ancestors, and reports the usage per node
 * and per tree. Through the public SDK entry (`./index.js`). The width scenario is the probe's (society-works
 * tree/probes/p1-verified-tree.mjs scenario "width"): a decomposer that returns 40 subgoals.
 */
import { describe, expect, it } from "vitest";
import { agentNodeSolver, llmNodeDecomposer, runVerifiedTaskTree, type TaskNode, type VerifiedTaskTreeOptions } from "./index.js";
import { functionModel } from "./testing.js";

const listOf = (goal: string): number[] => (/\[([-\d,\s]+)\]/.exec(goal)?.[1] ?? "").split(",").map(Number).filter(Number.isFinite);
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const goalFor = (xs: readonly number[]): string => `Compute the sum of these ${xs.length} integers: [${xs.join(", ")}].`;
const NUMS = [17, 42, 8, 91, 23, 56, 4, 73];

/** The sum scenario: a leaf with more than two numbers is insufficient, so the tree splits in halves. Ports report 10 tokens a call. */
function ports(counter: { calls: number }): Pick<VerifiedTaskTreeOptions, "solve" | "certify" | "decompose" | "compose"> {
  return {
    solve: async (node) => { counter.calls += 1; return { output: sum(listOf(node.goal)), usage: { totalTokens: 10 } }; },
    certify: async (node) => {
      counter.calls += 1;
      const xs = listOf(node.goal);
      if (xs.length > 2 && node.childIds.length === 0) return { verdict: "insufficient", evidence: "leaf too long", certificateKind: "execute" };
      return { verdict: Number(node.output) === sum(xs) ? "pass" : "fail", evidence: "checked", certificateKind: "execute", usage: { inputTokens: 3, outputTokens: 2 } };
    },
    decompose: async (node) => {
      counter.calls += 1;
      const xs = listOf(node.goal); const h = Math.ceil(xs.length / 2);
      return { subgoals: [{ goal: goalFor(xs.slice(0, h)) }, { goal: goalFor(xs.slice(h)) }], usage: { totalTokens: 10 } };
    },
    compose: (_parent: TaskNode, kids: readonly TaskNode[]) => sum(kids.map((k) => Number(k.output))),
  };
}

describe("runVerifiedTaskTree budget and usage (F-TREE-02)", () => {
  it("without a budget, every port call is charged to its node and all ancestors, and the tree reports its usage", async () => {
    const counter = { calls: 0 };
    const result = await runVerifiedTaskTree(goalFor(NUMS), { ...ports(counter), maxDepth: 2, concurrency: 1 });
    expect(result.verified).toBe(true);
    expect(result.usage.calls).toBe(counter.calls);
    expect(result.usage.nodes).toBe(result.nodes.length);
    expect(result.root.usage).toEqual({ calls: result.usage.calls, tokens: result.usage.tokens });
    // A parent's usage is its own port calls plus every descendant's.
    for (const node of result.nodes.filter((n) => n.childIds.length > 0)) {
      const kids = node.childIds.map((id) => result.nodes.find((n) => n.id === id)!);
      const own = node.usage!.calls - kids.reduce((total, k) => total + k.usage!.calls, 0);
      expect(own).toBeGreaterThan(0);
    }
    const leaf = result.nodes.find((n) => n.depth === 2)!;
    expect(leaf.usage).toEqual({ calls: 2, tokens: 15 }); // one solve (10) and one passing certify (3 + 2)
  });

  it("budget.maxCalls: no port call starts once the tree has made maxCalls calls, and the result names the budget", async () => {
    const counter = { calls: 0 };
    const result = await runVerifiedTaskTree(goalFor(NUMS), { ...ports(counter), maxDepth: 2, concurrency: 1, budget: { maxCalls: 5 } });
    expect(counter.calls).toBe(5);
    expect(result.usage.calls).toBe(5);
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("tree budget spent: maxCalls 5");
    expect(result.nodes.some((n) => n.status === "abandoned" && n.evidence === "tree budget spent: maxCalls 5")).toBe(true);
  });

  it("budget.maxTokens: no port call starts once the reported tokens reach maxTokens", async () => {
    const counter = { calls: 0 };
    const result = await runVerifiedTaskTree(goalFor(NUMS), { ...ports(counter), maxDepth: 2, concurrency: 1, budget: { maxTokens: 30 } });
    // solve 10, certify (insufficient, no usage) 0, decompose 10, solve 10 -> 30: the next call is refused.
    expect(result.usage.tokens).toBe(30);
    expect(counter.calls).toBe(result.usage.calls);
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("tree budget spent: maxTokens 30");
  });

  it("budget.maxNodes: a decomposition that would pass maxNodes abandons the node and creates no child", async () => {
    let solves = 0;
    const xs = Array.from({ length: 80 }, (_, i) => i + 1);
    const result = await runVerifiedTaskTree(goalFor(xs), {
      solve: async (node) => { solves += 1; return { output: listOf(node.goal).length > 2 ? 0 : sum(listOf(node.goal)) }; },
      certify: async (node) => ({ verdict: Number(node.output) === sum(listOf(node.goal)) ? "pass" : "fail", evidence: "checked", certificateKind: "execute" }),
      decompose: async () => ({ subgoals: Array.from({ length: 40 }, (_, i) => ({ goal: goalFor(xs.slice(i * 2, i * 2 + 2)) })) }),
      maxDepth: 3, maxAttemptsPerNode: 1, deadRouteThreshold: 1,
      budget: { maxNodes: 10 },
    });
    expect(result.nodes.length).toBe(1);
    expect(solves).toBe(1);
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("tree budget spent: maxNodes 10");
    expect(result.root.evidence).toBe("tree budget spent: maxNodes 10 (the tree holds 1 node; the decomposition adds 40)");
  });

  it("budget.maxNodes: a dynamic add that would pass maxNodes is refused and fails its node closed", async () => {
    const result = await runVerifiedTaskTree(goalFor([1, 2, 3, 4]), {
      solve: async (node) => ({ output: 0, discoveries: [{ op: "add", parentId: node.id, subgoals: [{ goal: goalFor([1, 2]) }, { goal: goalFor([3, 4]) }] }] }),
      certify: async () => ({ verdict: "fail", evidence: "x", certificateKind: "execute" }),
      decompose: async () => ({ subgoals: [] }),
      maxDepth: 2, budget: { maxNodes: 2 },
    });
    expect(result.nodes.length).toBe(1);
    expect(result.root.status).toBe("abandoned");
    expect(result.root.evidence).toContain("reason=max-nodes");
  });

  it("budget.maxNodes: once a split is refused, no port call starts anywhere in the tree", async () => {
    // Sum of 8 in halves: the root splits (3 nodes), then the left half's split would make 5 > 4 and is refused.
    const counter = { calls: 0 };
    let callsAtRefusal = -1;
    const result = await runVerifiedTaskTree(goalFor(NUMS), {
      ...ports(counter), maxDepth: 2, concurrency: 1, budget: { maxNodes: 4 },
      onEvent: (event) => { if (event.kind === "abandon" && callsAtRefusal < 0 && /maxNodes/.test(event.detail ?? "")) callsAtRefusal = counter.calls; },
    });
    expect(callsAtRefusal).toBe(6); // solve, certify and decompose of the root, then of the left half
    expect(counter.calls).toBe(callsAtRefusal); // the right half starts no solve, certify or decompose
    expect(result.usage).toMatchObject({ calls: 6, nodes: 3 });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("tree budget spent: maxNodes 4");
    const [left, right] = result.root.childIds.map((id) => result.nodes.find((n) => n.id === id)!);
    expect(left!.evidence).toBe("tree budget spent: maxNodes 4 (the tree holds 3 nodes; the decomposition adds 2)");
    expect(right!.status).toBe("abandoned");
    expect(right!.evidence).toBe("tree budget spent: maxNodes 4");
  });

  it("budget.maxNodes: a refused dynamic add stops the rest of the tree the same way", async () => {
    // The root splits [1,2] [3,4] (3 nodes); the first child's solve discovers two sub-steps (5 > 3), which is refused.
    let calls = 0;
    const result = await runVerifiedTaskTree(goalFor([1, 2, 3, 4]), {
      solve: async (node) => {
        calls += 1;
        const xs = listOf(node.goal);
        if (node.depth === 1 && xs[0] === 1) {
          return { output: 0, discoveries: [{ op: "add", parentId: node.id, subgoals: [{ goal: goalFor([1]) }, { goal: goalFor([2]) }] }] };
        }
        return { output: sum(xs) };
      },
      certify: async (node) => {
        calls += 1;
        const xs = listOf(node.goal);
        if (xs.length > 2 && node.childIds.length === 0) return { verdict: "insufficient", evidence: "leaf too long", certificateKind: "execute" };
        return { verdict: Number(node.output) === sum(xs) ? "pass" : "fail", evidence: "checked", certificateKind: "execute" };
      },
      decompose: async (node) => {
        calls += 1;
        const xs = listOf(node.goal);
        return { subgoals: [{ goal: goalFor(xs.slice(0, 2)) }, { goal: goalFor(xs.slice(2)) }] };
      },
      compose: (_parent, kids) => sum(kids.map((k) => Number(k.output))),
      maxDepth: 2, concurrency: 1, budget: { maxNodes: 3 },
    });
    expect(calls).toBe(4); // the root's solve, certify and decompose, then the first child's solve
    expect(result.nodes.length).toBe(3);
    expect(result.reason).toBe("tree budget spent: maxNodes 3");
    const [first, second] = result.root.childIds.map((id) => result.nodes.find((n) => n.id === id)!);
    expect(first!.evidence).toContain("dynamic add rejected:");
    expect(first!.evidence).toContain("reason=max-nodes");
    expect(second!.status).toBe("abandoned");
    expect(second!.evidence).toBe("tree budget spent: maxNodes 3");
  });

  it.each([
    ["maxCalls", { maxCalls: -1 }],
    ["maxCalls", { maxCalls: 1.5 }],
    ["maxTokens", { maxTokens: Number.NaN }],
    ["maxNodes", { maxNodes: 0 }],
  ] as const)("refuses an invalid budget.%s before any port call", async (field, budget) => {
    const counter = { calls: 0 };
    await expect(runVerifiedTaskTree(goalFor([1, 2]), { ...ports(counter), budget })).rejects.toThrow(new RegExp(`budget\\.${field}`));
    expect(counter.calls).toBe(0);
  });

  it("the built-in ports report their model usage, so budget.maxTokens bounds a tree of agentNodeSolver and llmNodeDecomposer", async () => {
    const model = functionModel({
      id: "tree-model",
      respond: (request) => {
        const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        const usage = { inputTokens: 15, outputTokens: 10, totalTokens: 25 };
        if (text.includes("Reply with ONLY a JSON array")) {
          const ys = listOf(/GOAL:\n([\s\S]*?)\n\n/.exec(text)?.[1] ?? ""); const h = Math.ceil(ys.length / 2);
          return { content: JSON.stringify([{ goal: goalFor(ys.slice(0, h)) }, { goal: goalFor(ys.slice(h)) }]), usage };
        }
        return { content: String(sum(listOf(text))), usage };
      },
    });
    const options: VerifiedTaskTreeOptions = {
      solve: agentNodeSolver({
        agentOf: () => ({ id: "adder", name: "Adder", instructions: "Add exactly.", model: model.id, tools: [] }),
        runAgentOptions: { providers: [model] },
        deliverableFrom: (output) => Number(typeof output.content === "string" ? output.content : NaN),
      }),
      certify: ports({ calls: 0 }).certify,
      decompose: llmNodeDecomposer({ model }),
      compose: (_parent, kids) => sum(kids.map((k) => Number(k.output))),
      maxDepth: 2, concurrency: 1,
    };
    const open = await runVerifiedTaskTree(goalFor(NUMS), options);
    expect(open.verified).toBe(true);
    expect(open.usage.tokens).toBeGreaterThanOrEqual(25 * model.calls);
    const callsBefore = model.calls;
    const bounded = await runVerifiedTaskTree(goalFor(NUMS), { ...options, budget: { maxTokens: 50 } });
    expect(bounded.verified).toBe(false);
    expect(model.calls - callsBefore).toBe(2);
    expect(bounded.reason).toBe("tree budget spent: maxTokens 50");
  });
});
