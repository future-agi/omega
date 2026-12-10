import { describe, it, expect } from "vitest";
import { runRsiGoal, runRsiPortfolio, defaultEntropyOf } from "./rsi-goal-runtime.js";
import type { NodeSolver, NodeCertifier, NodeDecomposer, TaskNode } from "./verified-task-tree.js";
import { normalizedExactMatchScorer, type HeldOutSource } from "./held-out-answer-verifier.js";
import { ORGAN_HOOK_CONTRACT_VERSION, type ObserveOrganHook, type OrganHookEvent } from "./task-tree-lifecycle.js";

// Stub ports (no model). Root needs decomposition; leaves pass; the parent verifies by composition.
const solve: NodeSolver = async (node) => ({ output: node.depth === 0 ? "ROOT_RAW" : "LEAF_OK" });
const certify: NodeCertifier = async (node) => {
  const o = node.output;
  if (o === "LEAF_OK") return { verdict: "pass", evidence: "leaf ok", certificateKind: "execute" };
  if (Array.isArray(o)) return { verdict: "pass", evidence: "composition ok", certificateKind: "execute" };
  return { verdict: "insufficient", evidence: "root needs decomposition", certificateKind: "none" };
};
const decompose: NodeDecomposer = async () => ({ subgoals: [{ goal: "part A" }, { goal: "part B" }] });

const answerSource = (gold: string): HeldOutSource => () => ({ kind: "answer", gold });
const node = (partial: Partial<TaskNode>): TaskNode => ({ id: "n", goal: "g", depth: 0, status: "pending", attempts: 0, childIds: [], ...partial });

describe("runRsiGoal — goal → verified tree (entropy depth) → held-out grade", () => {
  it("decomposes, verifies leaves + parent composition, and grades the final answer held-out", async () => {
    const res = await runRsiGoal({
      goal: "solve X",
      solve,
      certify,
      decompose,
      heldOut: { source: answerSource("FINAL"), scorer: normalizedExactMatchScorer(), answerOf: () => "FINAL" },
    });
    expect(res.verified).toBe(true);
    expect(res.nodes.length).toBeGreaterThanOrEqual(3); // root + 2 leaves
    expect(res.heldOutProven).toBe(true);
  });

  it("the HELD-OUT grader rejects a wrong final answer even when the tree verified internally", async () => {
    const res = await runRsiGoal({
      goal: "solve X",
      solve,
      certify,
      decompose,
      heldOut: { source: answerSource("FINAL"), scorer: normalizedExactMatchScorer(), answerOf: () => "WRONG" },
    });
    expect(res.verified).toBe(true); // the tree's own certificates passed
    expect(res.heldOutProven).toBe(false); // but the producer-independent bar caught it
  });

  it("runs without grading when no held-out reference is given", async () => {
    const res = await runRsiGoal({ goal: "solve X", solve, certify, decompose });
    expect(res.verified).toBe(true);
    expect(res.heldOutProven).toBeUndefined();
  });

  it("does not invoke the held-out answer extractor for an unverified tree", async () => {
    let answerCalls = 0;
    const res = await runRsiGoal({
      goal: "cannot verify",
      solve: async () => ({ output: undefined }),
      certify: async () => ({ verdict: "fail", evidence: "no proof", certificateKind: "none" }),
      decompose: async () => ({ subgoals: [] }),
      heldOut: {
        source: answerSource("FINAL"),
        scorer: normalizedExactMatchScorer(),
        answerOf: () => { answerCalls += 1; throw new Error("must not grade an unverified root"); }
      }
    });

    expect(res.verified).toBe(false);
    expect(res.heldOutProven).toBeUndefined();
    expect(answerCalls).toBe(0);
  });

  it("threads run identity, hooks, and pre-solve fan-out through the RSI goal runtime", async () => {
    let solveCalls = 0;
    const events: OrganHookEvent[] = [];
    const completedNodes: string[] = [];
    const observer: ObserveOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "rsi-observer",
      mode: "observe",
      points: ["pre-solve", "complete"],
      producer: { id: "observer", lineage: ["observer-family"] },
      invoke: (context) => {
        if (context.point === "complete") completedNodes.push(context.node.id);
        return { effects: [{ kind: "evidence", evidence: context.point }] };
      },
    };
    const res = await runRsiGoal({
      goal: "solve via fan-out",
      solve: async () => { solveCalls += 1; return { output: "LEAF_OK" }; },
      certify,
      decompose: async () => ({ subgoals: [
        { goal: "part A", independent: true, scope: ["a"] },
        { goal: "part B", independent: true, scope: ["b"] },
      ] }),
      runId: "rsi-run-1",
      treeId: "rsi-tree-1",
      hooks: [observer],
      onLifecycleEvent: (event) => events.push(event),
      fanOut: { decide: () => ({ kind: "fan-out" }) },
    });

    expect(res.verified).toBe(true);
    expect(res.runId).toBe("rsi-run-1");
    expect(res.treeId).toBe("rsi-tree-1");
    expect(res.nodes).toHaveLength(3);
    expect(solveCalls).toBe(2);
    expect(events.every((event) => event.runId === "rsi-run-1" && event.treeId === "rsi-tree-1")).toBe(true);
    expect(completedNodes).toEqual([res.root.id]);
    expect(res.lifecycleEvents).toEqual(events);
  });

  it("defaultEntropyOf: verified→0, unverified→ above the decompose threshold", () => {
    expect(defaultEntropyOf(node({ status: "verified" }))).toBe(0);
    expect(defaultEntropyOf(node({ status: "pending", attempts: 0 }))).toBeGreaterThanOrEqual(0.3);
  });

  it("runRsiPortfolio runs multiple goals concurrently, each graded held-out", async () => {
    const out = await runRsiPortfolio([
      { id: "g1", goal: "solve X", solve, certify, decompose, heldOut: { source: answerSource("A"), scorer: normalizedExactMatchScorer(), answerOf: () => "A" } },
      { id: "g2", goal: "solve Y", solve, certify, decompose, heldOut: { source: answerSource("A"), scorer: normalizedExactMatchScorer(), answerOf: () => "B" } },
    ]);
    expect(out.map((o) => o.id)).toEqual(["g1", "g2"]);
    expect(out[0]?.result.heldOutProven).toBe(true);
    expect(out[1]?.result.heldOutProven).toBe(false);
  });
});
