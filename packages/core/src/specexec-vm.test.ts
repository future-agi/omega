import { describe, expect, it } from "vitest";
import {
  BetaBinomialSpeculator,
  SpecExecVmCoordinator,
  SpeculativeDependencyGraph,
  computeSpeculativeOpDigest,
  overlappingResources,
  resourcesOverlap,
  type SpeculativeBranchFactory,
  type SpeculativeCoWBranch,
  type SpeculativeToolOp
} from "./specexec-vm.js";

describe("SpecExec-VM (Tomasulo dependency graph & Beta-Binomial gate)", () => {
  it("detects RAW, WAR, WAW, hierarchical path overlap, and irreversible barriers", () => {
    const ops: SpeculativeToolOp[] = [
      {
        id: "op1",
        toolName: "edit_file",
        args: { path: "/workspace/src/app.ts" },
        readSet: ["/workspace/src/app.ts"],
        writeSet: ["/workspace/src/app.ts"],
        estimatedExecMs: 20
      },
      {
        id: "op2",
        toolName: "read_dir",
        args: { path: "/workspace/src" },
        readSet: ["/workspace/src"],
        writeSet: [],
        effectClass: "pure",
        estimatedExecMs: 15
      },
      {
        id: "op3",
        toolName: "edit_other",
        args: { path: "/workspace/docs/readme.md" },
        readSet: ["/workspace/docs/readme.md"],
        writeSet: ["/workspace/docs/readme.md"],
        estimatedExecMs: 25
      },
      {
        id: "op4",
        toolName: "overwrite_src",
        args: { path: "/workspace/src/app.ts" },
        readSet: [],
        writeSet: ["/workspace/src/app.ts"],
        estimatedExecMs: 10
      },
      {
        id: "op5",
        toolName: "wire_transfer",
        args: { amount: 500 },
        readSet: ["/ledger/main"],
        writeSet: ["/ledger/main"],
        effectClass: "irreversible",
        estimatedExecMs: 30
      }
    ];

    expect(resourcesOverlap("/workspace/src", "/workspace/src/app.ts")).toBe(true);
    expect(resourcesOverlap("/workspace/src", "/workspace/docs/readme.md")).toBe(false);
    expect(overlappingResources(["/workspace/src/*"], ["/workspace/src/a.ts", "/workspace/other"])).toEqual([
      "/workspace/src/a.ts"
    ]);

    const graph = new SpeculativeDependencyGraph(ops, { cowRenamingEnabled: true });
    const hazards = graph.computeHazards();

    // op1 -> op2 is RAW (op1 writes /workspace/src/app.ts, op2 reads parent /workspace/src)
    expect(hazards.some((h) => h.kind === "RAW" && h.fromId === "op1" && h.toId === "op2")).toBe(true);
    // op1 -> op4 is WAW and WAR
    expect(hazards.some((h) => h.kind === "WAW" && h.fromId === "op1" && h.toId === "op4")).toBe(true);
    expect(hazards.some((h) => h.kind === "WAR" && h.fromId === "op1" && h.toId === "op4")).toBe(true);
    // op2 -> op4 is WAR (op2 reads /workspace/src, op4 writes /workspace/src/app.ts)
    expect(hazards.some((h) => h.kind === "WAR" && h.fromId === "op2" && h.toId === "op4")).toBe(true);
    // op5 has IRREVERSIBLE_BARRIER from every earlier op
    expect(hazards.filter((h) => h.kind === "IRREVERSIBLE_BARRIER" && h.toId === "op5")).toHaveLength(4);

    // op1 and op3 are independent and can start concurrently in wave 0
    const emptyCommitted = new Set<string>();
    expect(graph.canExecuteSpeculatively("op1", emptyCommitted)).toBe(true);
    expect(graph.canExecuteSpeculatively("op3", emptyCommitted)).toBe(true);
    expect(graph.canExecuteSpeculatively("op2", emptyCommitted)).toBe(false); // blocked by RAW on op1
    expect(graph.canExecuteSpeculatively("op5", emptyCommitted)).toBe(false); // irreversible fence

    // With CoW renaming enabled, once op1 commits, op4 can execute concurrently with op2 (WAR renamed!)
    const afterOp1 = new Set(["op1"]);
    expect(graph.canExecuteSpeculatively("op2", afterOp1)).toBe(true);
    expect(graph.canExecuteSpeculatively("op4", afterOp1)).toBe(true);

    // Irreversible op5 unlocks only after op1..op4 ALL commit
    expect(graph.canExecuteSpeculatively("op5", new Set(["op1", "op2", "op3"]))).toBe(false);
    expect(graph.canExecuteSpeculatively("op5", new Set(["op1", "op2", "op3", "op4"]))).toBe(true);

    const schedule = graph.buildSchedule();
    expect(schedule.waves[0]!.opIds).toEqual(["op1", "op3"]);
    expect(schedule.theoreticalSpeedup).toBeGreaterThan(1.4);
  });

  it("applies exact Beta-Binomial expected-value gate and forbids irreversible speculation", () => {
    const speculator = new BetaBinomialSpeculator({ alpha0: 2, beta0: 2 });
    // Prior E[p] = 0.5.
    // Benefit = 0.5 * (1 * 40) = 20; Cost = 5 + 0.5 * 10 = 10 -> 20 > 10 => speculate!
    const d1 = speculator.decide({
      key: "lint_check",
      effectClass: "pure",
      lambda: 1,
      tExec: 40,
      cSpec: 5,
      cFork: 10
    });
    expect(d1.speculate).toBe(true);
    expect(d1.expectedHitProb).toBeCloseTo(0.5, 6);
    expect(d1.expectedLatencyBenefit).toBeCloseTo(20, 6);
    expect(d1.expectedCost).toBeCloseTo(10, 6);
    expect(d1.netExpectedValue).toBeCloseTo(10, 6);

    // Irreversible is ALWAYS rejected even with huge EV
    const dIrrev = speculator.decide({
      key: "lint_check",
      effectClass: "irreversible",
      lambda: 10,
      tExec: 1000,
      cSpec: 0,
      cFork: 0
    });
    expect(dIrrev.speculate).toBe(false);
    expect(dIrrev.reason).toBe("irreversible_forbidden");

    // Observe 12 consecutive misses -> posterior E[p] = 2 / 16 = 0.125
    // Benefit = 0.125 * 40 = 5; Cost = 5 + 0.875 * 10 = 13.75 -> 5 <= 13.75 => stop speculating!
    for (let i = 0; i < 12; i += 1) {
      speculator.observe("lint_check", false);
    }
    const d2 = speculator.decide({
      key: "lint_check",
      effectClass: "pure",
      lambda: 1,
      tExec: 40,
      cSpec: 5,
      cFork: 10
    });
    expect(d2.speculate).toBe(false);
    expect(d2.reason).toBe("ev_non_positive");
    expect(d2.expectedHitProb).toBeCloseTo(2 / 16, 6);
  });

  it("retires speculative hits and cleanly discards misses in the ROB coordinator", async () => {
    let canonicalVersion = 0;
    const discardedOps: string[] = [];

    const factory: SpeculativeBranchFactory<string> = {
      currentStateDigest: () => `state_v${canonicalVersion}`,
      launchBranch: async (op): Promise<SpeculativeCoWBranch<string>> => {
        const baseStateDigest = `state_v${canonicalVersion}`;
        return {
          branchId: `br_${op.id}`,
          opId: op.id,
          opDigest: computeSpeculativeOpDigest(op.toolName, op.args),
          baseStateDigest,
          resultPromise: Promise.resolve(`spec_out_${op.id}`),
          startedAtHrNs: process.hrtime.bigint(),
          commit: async () => {
            if (op.writeSet.length > 0) canonicalVersion += 1;
            return { committedStateDigest: `state_v${canonicalVersion}`, commitLatencyMs: 0.05 };
          },
          discard: async () => {
            discardedOps.push(op.id);
            return { discardLatencyMs: 0.02 };
          }
        };
      },
      executeDirect: async (op) => {
        if (op.writeSet.length > 0) canonicalVersion += 1;
        return { result: `direct_out_${op.id}`, stateDigest: `state_v${canonicalVersion}` };
      }
    };

    const predictedOps: SpeculativeToolOp[] = [
      { id: "a", toolName: "read", args: { f: "1" }, readSet: ["/a"], writeSet: [], effectClass: "pure", estimatedExecMs: 30 },
      { id: "b", toolName: "write", args: { f: "2", v: "predicted" }, readSet: [], writeSet: ["/b"], effectClass: "reversible", estimatedExecMs: 30 }
    ];
    const graph = new SpeculativeDependencyGraph(predictedOps);
    const speculator = new BetaBinomialSpeculator({ alpha0: 4, beta0: 1 });
    const coord = new SpecExecVmCoordinator(speculator, factory);

    const prefetched = await coord.prefetchReady(graph);
    expect(prefetched).toEqual(["a", "b"]);

    // Step a: exact HIT
    const resA = await coord.commitOrFallback(predictedOps[0]!);
    expect(resA.mode).toBe("speculative_hit");
    expect(resA.result).toBe("spec_out_a");

    // Step b: MISS (actual args differ from predicted)
    const resB = await coord.commitOrFallback({
      ...predictedOps[1]!,
      args: { f: "2", v: "actual_different" }
    });
    expect(resB.mode).toBe("speculative_miss_fallback");
    expect(resB.result).toBe("direct_out_b");
    expect(discardedOps).toEqual(["b"]);

    const m = coord.metrics();
    expect(m.hits).toBe(1);
    expect(m.misses).toBe(1);
    expect(m.maxDiscardLatencyMs).toBeLessThan(1);
  });
});
