import { describe, expect, it } from "vitest";
import {
  BetaBinomialSpeculator,
  SpecExecVmCoordinator,
  SpeculativeDependencyGraph,
  type SpeculativeToolOp
} from "@omega/core";
import type { HostedBackend } from "./backend.js";
import {
  CoWWorkspaceOverlay,
  SpeculativeCoWForkRunner
} from "./speculative-fork.js";

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("SpeculativeCoWForkRunner & SpecExec-VM End-to-End Benchmark", () => {
  it("achieves >= 2.5x wall-clock speedup and 0 dirty-state leaks across hits, misses, and hazards", async () => {
    const opLatencyMs = 24;
    const initialFiles: Record<string, string> = {
      "/workspace/src/a.ts": "export const a = 1;",
      "/workspace/src/b.ts": "export const b = 2;",
      "/workspace/src/c.ts": "export const c = 3;",
      "/workspace/src/d.ts": "export const d = 4;",
      "/workspace/src/e.ts": "export const e = 5;",
      "/workspace/src/f.ts": "export const f = 6;",
      "/workspace/src/g.ts": "export const g = 7;",
      "/workspace/src/h.ts": "export const h = 8;"
    };

    // 8-operation workload:
    // Wave 0 (6 independent ops: 5 pure reads + 1 isolated write)
    // Wave 1 (1 RAW dependent write + 1 independent write)
    const workload: SpeculativeToolOp[] = [
      { id: "r1", toolName: "analyze_file", args: { path: "/workspace/src/a.ts" }, readSet: ["/workspace/src/a.ts"], writeSet: [], effectClass: "pure", estimatedExecMs: opLatencyMs },
      { id: "r2", toolName: "analyze_file", args: { path: "/workspace/src/b.ts" }, readSet: ["/workspace/src/b.ts"], writeSet: [], effectClass: "pure", estimatedExecMs: opLatencyMs },
      { id: "r3", toolName: "analyze_file", args: { path: "/workspace/src/c.ts" }, readSet: ["/workspace/src/c.ts"], writeSet: [], effectClass: "pure", estimatedExecMs: opLatencyMs },
      { id: "r4", toolName: "analyze_file", args: { path: "/workspace/src/d.ts" }, readSet: ["/workspace/src/d.ts"], writeSet: [], effectClass: "pure", estimatedExecMs: opLatencyMs },
      { id: "r5", toolName: "analyze_file", args: { path: "/workspace/src/e.ts" }, readSet: ["/workspace/src/e.ts"], writeSet: [], effectClass: "pure", estimatedExecMs: opLatencyMs },
      { id: "w1", toolName: "transform_file", args: { path: "/workspace/src/f.ts", suffix: "_v2" }, readSet: ["/workspace/src/f.ts"], writeSet: ["/workspace/src/f.ts"], effectClass: "reversible", estimatedExecMs: opLatencyMs },
      { id: "r6", toolName: "analyze_file", args: { path: "/workspace/src/g.ts" }, readSet: ["/workspace/src/g.ts"], writeSet: [], effectClass: "pure", estimatedExecMs: opLatencyMs },
      // RAW dependent on w1: reads /workspace/src/f.ts and writes /workspace/src/h.ts
      { id: "w2", toolName: "aggregate_file", args: { src: "/workspace/src/f.ts", dst: "/workspace/src/h.ts" }, readSet: ["/workspace/src/f.ts"], writeSet: ["/workspace/src/h.ts"], effectClass: "reversible", estimatedExecMs: opLatencyMs }
    ];

    const runExecutor = async (
      op: SpeculativeToolOp,
      view: { read(p: string): string | undefined; write(p: string, c: string): void }
    ): Promise<string> => {
      await sleepMs(opLatencyMs);
      if (op.toolName === "analyze_file") {
        const content = view.read(String(op.args.path)) ?? "";
        return `len=${content.length}`;
      }
      if (op.toolName === "transform_file") {
        const p = String(op.args.path);
        const next = `${view.read(p) ?? ""}${String(op.args.suffix)}`;
        view.write(p, next);
        return next;
      }
      if (op.toolName === "aggregate_file") {
        const src = view.read(String(op.args.src)) ?? "";
        const dst = String(op.args.dst);
        const next = `agg(${src})`;
        view.write(dst, next);
        return next;
      }
      return "noop";
    };

    // 1. Sequential baseline
    const seqWorkspace = new CoWWorkspaceOverlay(initialFiles);
    const seqRunner = new SpeculativeCoWForkRunner({
      workspace: seqWorkspace,
      executor: (op, view) => runExecutor(op, view)
    });
    const seqStart = process.hrtime.bigint();
    const seqOutputs: string[] = [];
    for (const op of workload) {
      const r = await seqRunner.executeDirect(op);
      seqOutputs.push(r.result);
    }
    const seqMs = Number(process.hrtime.bigint() - seqStart) / 1_000_000;

    // 2. SpecExec-VM out-of-order speculative execution
    const specWorkspace = new CoWWorkspaceOverlay(initialFiles);
    const specRunner = new SpeculativeCoWForkRunner({
      workspace: specWorkspace,
      executor: (op, view) => runExecutor(op, view)
    });
    const graph = new SpeculativeDependencyGraph(workload);
    const speculator = new BetaBinomialSpeculator({ alpha0: 8, beta0: 1 });
    const coord = new SpecExecVmCoordinator(speculator, specRunner, {
      lambda: 1,
      cSpec: 1,
      cFork: 1
    });

    const specStart = process.hrtime.bigint();
    const specOutputs: string[] = [];
    await coord.prefetchReady(graph);
    for (const op of workload) {
      const stepRes = await coord.commitOrFallback(op);
      specOutputs.push(stepRes.result);
      await coord.prefetchReady(graph);
    }
    const specMs = Number(process.hrtime.bigint() - specStart) / 1_000_000;

    const speedup = seqMs / specMs;

    // Exact bit-for-bit state and output equivalence!
    expect(specOutputs).toEqual(seqOutputs);
    expect(specWorkspace.stateDigest()).toBe(seqWorkspace.stateDigest());
    expect(specWorkspace.read("/workspace/src/h.ts")).toBe("agg(export const f = 6;_v2)");
    expect(speedup).toBeGreaterThanOrEqual(2.5);

    // 3. Adversarial miss + hazard discard test: 20 deliberate misses writing dirty markers -> 0 leaks, <1 ms discard!
    const preMissDigest = specWorkspace.stateDigest();
    const missRunner = new SpeculativeCoWForkRunner({
      workspace: specWorkspace,
      executor: async (op, view) => {
        // Speculative branch aggressively mutates & deletes files
        view.write("/workspace/src/a.ts", "CORRUPTED_BY_SPECULATION");
        view.write(`/workspace/dirty_${op.id}.tmp`, "MUST_NEVER_LEAK");
        view.delete("/workspace/src/b.ts");
        await sleepMs(10);
        return "dirty_branch";
      }
    });

    const branches = await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        missRunner.launchBranch({
          id: `miss_${idx}`,
          toolName: "risky_edit",
          args: { idx },
          readSet: ["/workspace/src/a.ts"],
          writeSet: ["/workspace/src/a.ts", `/workspace/dirty_${idx}.tmp`],
          effectClass: "reversible"
        })
      )
    );

    const discardLatencies: number[] = [];
    for (const br of branches) {
      const { discardLatencyMs } = await br.discard();
      discardLatencies.push(discardLatencyMs);
    }

    const runnerMetrics = missRunner.metrics();
    expect(specWorkspace.stateDigest()).toBe(preMissDigest);
    expect(specWorkspace.read("/workspace/src/a.ts")).toBe("export const a = 1;");
    expect(specWorkspace.read("/workspace/src/b.ts")).toBe("export const b = 2;");
    expect(specWorkspace.read("/workspace/dirty_0.tmp")).toBeUndefined();
    expect(runnerMetrics.dirtyStateLeaksDetected).toBe(0);
    expect(runnerMetrics.dirtyStateLeakChecks).toBe(16);
    expect(runnerMetrics.activeBranches).toBe(0);
    expect(runnerMetrics.maxDiscardLatencyMs).toBeLessThan(1.0);
    expect(Math.max(...discardLatencies)).toBeLessThan(1.0);
  });

  it("forbids speculating irreversible ops and cleans up hosted CoW forks on miss", async () => {
    const removedForkIds: string[] = [];
    let forkSeq = 0;
    const fakeBackend: HostedBackend = {
      service: "omega",
      networkBlocked: true,
      create: async () => "sbx_parent",
      run: async () => ({ exitCode: 0, output: "" }),
      writeFile: async () => undefined,
      readFile: async () => new Uint8Array(),
      remove: async (id) => {
        removedForkIds.push(id);
      },
      fork: async (_parentId, opts) => {
        forkSeq += 1;
        return [`sbx_fork_${forkSeq}_${opts?.name ?? "cow"}`];
      }
    };

    const workspace = new CoWWorkspaceOverlay({ "/workspace/k": "v0" });
    const runner = new SpeculativeCoWForkRunner({
      workspace,
      hosted: { backend: fakeBackend, parentSandboxId: "sbx_parent" },
      executor: async (_op, view, ctx) => {
        view.write("/workspace/k", `mutated_in_${ctx.hostedForkSandboxId ?? "local"}`);
        return ctx.hostedForkSandboxId ?? "local";
      }
    });

    await expect(
      runner.launchBranch({
        id: "irrev_1",
        toolName: "delete_prod_db",
        args: {},
        readSet: [],
        writeSet: ["db://prod"],
        effectClass: "irreversible"
      })
    ).rejects.toThrow(/irreversible/);

    const branch = await runner.launchBranch({
      id: "fork_miss_1",
      toolName: "edit_k",
      args: {},
      readSet: ["/workspace/k"],
      writeSet: ["/workspace/k"],
      effectClass: "reversible"
    });
    const { discardLatencyMs } = await branch.discard();
    await sleepMs(5);

    expect(discardLatencyMs).toBeLessThan(1.0);
    expect(workspace.read("/workspace/k")).toBe("v0");
    expect(removedForkIds).toHaveLength(1);
    expect(removedForkIds[0]).toContain("sbx_fork_1_");
  });
});
