/**
 * F-TREE-01 conformance: `runVerifiedTaskTree` can be cancelled, and a throwing `solve`, `certify`, `decompose`,
 * `replan` or `reorganize` stops the whole tree; a throwing fan-out decision falls back to solving the node.
 *
 * Through the public SDK entry (`./index.js`), as a user imports `@omega/core`. The scenarios are the probe's
 * (society-works tree/probes/p1-verified-tree.mjs scenario "abort" and p1b-throw-cancel.mjs): a sum of integers,
 * a leaf the executed check can verify holds at most two numbers, so the tree must decompose.
 */
import { describe, expect, it } from "vitest";
import {
  agentNodeSolver, llmNodeDecomposer, runVerifiedTaskTree, subSocietyNodeSolver,
  type NodeDecomposer, type NodeSolver, type SocietyRunResult, type TaskNode, type TaskTreeFanOutOptions,
} from "./index.js";
import { functionModel } from "./testing.js";

const NUMS = [17, 42, 8, 91, 23, 56, 4, 73];
const listOf = (goal: string): number[] => (/\[([-\d,\s]+)\]/.exec(goal)?.[1] ?? "").split(",").map(Number).filter(Number.isFinite);
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const goalFor = (xs: readonly number[]): string => `Compute the sum of these ${xs.length} integers: [${xs.join(", ")}].`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const halves = async (node: TaskNode) => {
  const xs = listOf(node.goal); const h = Math.ceil(xs.length / 2);
  return { subgoals: [{ goal: goalFor(xs.slice(0, h)) }, { goal: goalFor(xs.slice(h)) }] };
};
const pairs = async (node: TaskNode) => {
  const xs = listOf(node.goal); const out = [];
  for (let i = 0; i < xs.length; i += 2) out.push({ goal: goalFor(xs.slice(i, i + 2)) });
  return { subgoals: out };
};
const certifySum = async (node: TaskNode) => {
  const xs = listOf(node.goal);
  if (xs.length > 2 && node.childIds.length === 0) return { verdict: "insufficient" as const, evidence: "leaf too long", certificateKind: "execute" as const };
  const ok = Number(node.output) === sum(xs);
  return { verdict: ok ? "pass" as const : "fail" as const, evidence: ok ? "ok" : "wrong", certificateKind: "execute" as const };
};
const compose = (_parent: TaskNode, kids: readonly TaskNode[]) => sum(kids.map((k) => Number(k.output)));

describe("runVerifiedTaskTree cancellation (F-TREE-01)", () => {
  it("abort: once the signal aborts no solve, certify or decompose starts, and the tree rejects with an AbortError", async () => {
    const ac = new AbortController();
    let solves = 0;
    let portCallsAfterAbort = 0;
    const tree = runVerifiedTaskTree(goalFor(NUMS), {
      signal: ac.signal,
      solve: async (node) => {
        solves += 1;
        if (ac.signal.aborted) portCallsAfterAbort += 1;
        if (solves === 3) ac.abort(new Error("user pressed stop"));
        await sleep(5);
        return { output: sum(listOf(node.goal)) };
      },
      certify: async (node) => { if (ac.signal.aborted) portCallsAfterAbort += 1; return certifySum(node); },
      decompose: async (node) => { if (ac.signal.aborted) portCallsAfterAbort += 1; return halves(node); },
      compose, maxDepth: 2, concurrency: 1,
    });
    await expect(tree).rejects.toMatchObject({ name: "AbortError", message: "user pressed stop" });
    await sleep(40);
    expect(solves).toBe(3);
    expect(portCallsAfterAbort).toBe(0);
  });

  it("abort: the tree rejects at once even while a port ignores the signal and keeps running", async () => {
    const ac = new AbortController();
    let release: (() => void) | undefined;
    const started = Date.now();
    const tree = runVerifiedTaskTree(goalFor([1, 2]), {
      signal: ac.signal,
      // This solve never looks at ctx.signal: it only ends when the test releases it.
      solve: () => new Promise((resolve) => { release = () => resolve({ output: 3 }); setTimeout(() => ac.abort(), 10); }),
      certify: certifySum, decompose: halves,
    });
    await expect(tree).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeLessThan(1_000);
    release?.();
  });

  it("abort: an already-aborted signal rejects before any port call", async () => {
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    await expect(runVerifiedTaskTree(goalFor([1, 2]), {
      signal: ac.signal,
      solve: async () => { calls += 1; return { output: 3 }; },
      certify: async () => { calls += 1; return { verdict: "pass", evidence: "ok", certificateKind: "execute" }; },
      decompose: async () => { calls += 1; return { subgoals: [] }; },
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(0);
  });

  it("throw: a port that throws rejects the tree and no queued sibling starts afterwards", async () => {
    let solves = 0;
    let solvesAfterReject = 0;
    let rejected = false;
    const signals: AbortSignal[] = [];
    const certifyAndDecomposeSignals: AbortSignal[] = [];
    const tree = runVerifiedTaskTree(goalFor(Array.from({ length: 16 }, (_, i) => i + 1)), {
      solve: async (node, ctx) => {
        solves += 1;
        if (rejected) solvesAfterReject += 1;
        if (ctx.signal !== undefined) signals.push(ctx.signal);
        const n = solves;
        await sleep(20);
        if (n === 2) throw new Error("vendor 429");
        return { output: sum(listOf(node.goal)) };
      },
      certify: async (node, ctx) => { if (ctx?.signal !== undefined) certifyAndDecomposeSignals.push(ctx.signal); return certifySum(node); },
      decompose: async (node, ctx) => { if (ctx?.signal !== undefined) certifyAndDecomposeSignals.push(ctx.signal); return pairs(node); },
      compose, maxDepth: 1, concurrency: 4,
    });
    await expect(tree).rejects.toThrow("vendor 429");
    rejected = true;
    const atReject = solves;
    await sleep(120);
    expect(solvesAfterReject).toBe(0);
    expect(solves).toBe(atReject);
    // Every port the tree started was handed a signal, and the tree aborted it when it stopped.
    expect(signals.length).toBe(atReject);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    // certify and decompose get the same tree signal: the root's certify and its decompose ran before the throw.
    expect(certifyAndDecomposeSignals.length).toBeGreaterThanOrEqual(2);
    expect(certifyAndDecomposeSignals.every((signal) => signal.aborted)).toBe(true);
  });

  it("throw: a replan or a reorganize that throws rejects the tree as well", async () => {
    await expect(runVerifiedTaskTree(goalFor([1, 2]), {
      solve: async () => ({ output: 0 }), certify: certifySum, decompose: halves,
      replan: async () => { throw new Error("replan exploded"); },
    })).rejects.toThrow("replan exploded");
    await expect(runVerifiedTaskTree(goalFor([1, 2, 3, 4]), {
      solve: async (node) => ({ output: sum(listOf(node.goal)) }), certify: certifySum, decompose: halves, compose, maxDepth: 1,
      reorganize: async () => { throw new Error("reorganize exploded"); },
    })).rejects.toThrow("reorganize exploded");
  });

  it("a throwing fanOut.decide, or a throwing decompose that a fan-out asked for, does not stop the tree: the node is solved", async () => {
    const cases: ReadonlyArray<{ readonly fanOut: TaskTreeFanOutOptions; readonly decompose: NodeDecomposer; readonly message: string }> = [
      { fanOut: { decide: async () => { throw new Error("decide exploded"); } }, decompose: halves, message: "decide exploded" },
      { fanOut: { decide: async () => ({ kind: "fan-out" }) }, decompose: async () => { throw new Error("decompose exploded"); }, message: "decompose exploded" },
    ];
    for (const { fanOut, decompose, message } of cases) {
      const skipped: string[] = [];
      const result = await runVerifiedTaskTree(goalFor([1, 2]), {
        solve: async (node) => ({ output: sum(listOf(node.goal)) }), certify: certifySum, decompose, fanOut,
        onEvent: (event) => { if (event.kind === "fanout_skipped") skipped.push(event.detail ?? ""); },
      });
      expect(result.verified).toBe(true);
      expect(result.root.attempts).toBe(1);
      expect(skipped).toEqual([`decision failed: ${message}`]);
    }
  });

  it("subSocietyNodeSolver hands the tree's signal to runSociety and reports no usage, so budget.maxTokens does not bound it", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const treeSignals: AbortSignal[] = [];
    const subSociety = subSocietyNodeSolver({
      candidatesFor: () => [],
      runSocietyImpl: async (_goal, _candidates, _policy, runtimeOptions) => {
        signals.push(runtimeOptions?.signal);
        return { mergedArtifact: "3", status: "completed" } as unknown as SocietyRunResult;
      },
      deliverableFrom: (run) => Number(run.mergedArtifact),
    });
    // Record the signal the tree hands solve, then let subSocietyNodeSolver run as usual.
    const solve: NodeSolver = (node, ctx) => { if (ctx.signal !== undefined) treeSignals.push(ctx.signal); return subSociety(node, ctx); };
    const result = await runVerifiedTaskTree(goalFor([1, 2]), { solve, certify: certifySum, decompose: halves, budget: { maxTokens: 1 } });
    expect(result.verified).toBe(true);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(treeSignals).toHaveLength(1);
    expect(signals[0]).toBe(treeSignals[0]);
    expect(result.usage).toMatchObject({ calls: 2, tokens: 0 });
  });

  it("the signal reaches every port: solve, certify and decompose each get the tree's own ctx.signal", async () => {
    const seen: { solve: AbortSignal[]; certify: AbortSignal[]; decompose: AbortSignal[] } = { solve: [], certify: [], decompose: [] };
    const result = await runVerifiedTaskTree(goalFor([1, 2, 3, 4]), {
      solve: async (node, ctx) => { if (ctx.signal !== undefined) seen.solve.push(ctx.signal); return { output: sum(listOf(node.goal)) }; },
      certify: async (node, ctx) => { if (ctx?.signal !== undefined) seen.certify.push(ctx.signal); return certifySum(node); },
      decompose: async (node, ctx) => { if (ctx?.signal !== undefined) seen.decompose.push(ctx.signal); return halves(node); },
      compose, maxDepth: 1,
    });
    expect(result.verified).toBe(true);
    expect(seen.solve).toHaveLength(3);
    expect(seen.certify).toHaveLength(4);
    expect(seen.decompose).toHaveLength(1);
    // One signal for the whole run (the throw test sees it abort when the tree stops), not one per port.
    const treeSignal = seen.solve[0];
    expect(treeSignal).toBeInstanceOf(AbortSignal);
    for (const signal of [...seen.solve, ...seen.certify, ...seen.decompose]) expect(signal).toBe(treeSignal);
  });

  it("the built-in ports pass the signal on: agentNodeSolver's model call and llmNodeDecomposer's model call carry it", async () => {
    const requestSignals: Array<AbortSignal | undefined> = [];
    const model = functionModel({
      id: "tree-model",
      respond: (request) => {
        requestSignals.push(request.signal);
        const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        if (text.includes("Reply with ONLY a JSON array")) {
          const xs = listOf(/GOAL:\n([\s\S]*?)\n\n/.exec(text)?.[1] ?? ""); const h = Math.ceil(xs.length / 2);
          return { content: JSON.stringify([{ goal: goalFor(xs.slice(0, h)) }, { goal: goalFor(xs.slice(h)) }]) };
        }
        return { content: String(sum(listOf(text))) };
      },
    });
    const ac = new AbortController();
    const result = await runVerifiedTaskTree(goalFor([5, 6, 7, 8]), {
      signal: ac.signal,
      solve: agentNodeSolver({
        agentOf: () => ({ id: "adder", name: "Adder", instructions: "Add exactly.", model: model.id, tools: [] }),
        runAgentOptions: { providers: [model] },
        deliverableFrom: (output) => Number(typeof output.content === "string" ? output.content : NaN),
      }),
      certify: certifySum,
      decompose: llmNodeDecomposer({ model }),
      compose, maxDepth: 1,
    });
    expect(result.verified).toBe(true);
    expect(requestSignals.length).toBeGreaterThanOrEqual(4);
    expect(requestSignals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });
});
