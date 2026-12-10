// The process kernel tells subscribers about every status transition it commits. This is the
// hook a harness uses to reach the code running a process: a kill, stop, requestStop, fail or preemption of
// a row must reach the `main` behind it, not only relabel the row. `onTransition` is optional on the
// interface (ruling 109 a): a kernel written by hand without it still has its stops delivered, by reading,
// and only its status moves wake a waiter.

import { describe, expect, it } from "vitest";

import {
  createAgentProcessKernel,
  type AgentProcessKernel,
  type AgentProcessTransition
} from "./harness-os-process-kernel.js";
import { createDurableProcessKernel, preemptProcess, type AgentProcessKernelSnapshotStore } from "./harness-os-runtime.js";
import { createProcessStopSignals, type HarnessSdkError } from "./harness-os-sdk.js";

function running(kernel: AgentProcessKernel, id: string): void {
  kernel.spawn({ id, identity: { role: "worker" } });
  kernel.start(id);
}

/** A kernel written by hand: an Omega kernel seen through a view that has no `onTransition`. */
function withoutOnTransition(kernel: AgentProcessKernel): AgentProcessKernel {
  return new Proxy(kernel, {
    get: (target, key) => {
      if (key === "onTransition") return undefined;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolve with the settled value, or "pending" when `promise` has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
  return Promise.race([promise, sleep(ms).then(() => "pending" as const)]);
}

describe("AgentProcessKernel.onTransition", () => {
  it("delivers each committed transition with its from and to status and the event it appended", () => {
    const kernel = createAgentProcessKernel();
    const seen: AgentProcessTransition[] = [];
    kernel.onTransition!((transition) => seen.push(transition));
    running(kernel, "p1");
    kernel.pause("p1", { reason: "operator pause" });
    kernel.kill("p1", { reason: "operator kill" });
    expect(seen.map((t) => `${t.processId}:${t.from}->${t.to}:${t.event.type}`)).toEqual([
      "p1:starting->running:started",
      "p1:running->paused:paused",
      "p1:paused->killed:killed"
    ]);
    expect(seen[2]!.event.reason).toBe("operator kill");
    expect(seen[2]!.record.status).toBe("killed");
  });

  it("stops delivering after the returned unsubscribe runs", () => {
    const kernel = createAgentProcessKernel();
    const seen: string[] = [];
    const unsubscribe = kernel.onTransition!((transition) => seen.push(transition.to));
    running(kernel, "p1");
    unsubscribe();
    kernel.kill("p1");
    expect(seen).toEqual(["running"]);
  });

  it("keeps the transition and the later listeners when one listener throws", () => {
    const kernel = createAgentProcessKernel();
    const later: string[] = [];
    kernel.onTransition!(() => {
      throw new Error("listener bug");
    });
    kernel.onTransition!((transition) => later.push(transition.to));
    running(kernel, "p1");
    const killed = kernel.kill("p1");
    expect(killed.status).toBe("killed");
    expect(kernel.getProcess("p1")?.status).toBe("killed");
    expect(later).toEqual(["running", "killed"]);
  });

  it("reaches subscribers through the durable kernel, a preemption included", () => {
    let saved = 0;
    const store: AgentProcessKernelSnapshotStore = { loadSnapshot: () => undefined, saveSnapshot: () => void (saved += 1) };
    const kernel = createDurableProcessKernel(createAgentProcessKernel(), store);
    const seen: AgentProcessTransition[] = [];
    kernel.onTransition!((transition) => seen.push(transition));
    running(kernel, "p1");
    preemptProcess(kernel, "p1", "a critical item is starving");
    expect(seen.map((t) => t.to)).toEqual(["running", "paused"]);
    expect(seen[1]!.event.metadata).toMatchObject({ preempted: true });
    expect(saved).toBeGreaterThan(0);
  });

  it("delivers every status move the event log records, for every verb, and nothing else", () => {
    let clock = Date.parse("2026-10-23T09:00:00Z");
    const kernel = createAgentProcessKernel({ now: () => clock });
    const seen: string[] = [];
    kernel.onTransition!((t) => seen.push(`${t.processId}:${t.from}->${t.to}:${t.event.type}`));
    running(kernel, "p1");
    kernel.heartbeat("p1");
    kernel.pause("p1");
    kernel.resume("p1");
    kernel.hibernate("p1");
    kernel.wake("p1");
    kernel.requestStop("p1");
    kernel.stop("p1");
    running(kernel, "p2");
    kernel.kill("p2");
    running(kernel, "p3");
    kernel.fail("p3", "operator fail");
    kernel.spawn({ id: "p4", identity: { role: "worker" }, budget: { maxTokens: 10 }, policy: { killOnBudgetExceeded: true } });
    kernel.start("p4");
    kernel.recordSpend("p4", { tokens: 50 });
    running(kernel, "p5");
    clock += 60_000;
    kernel.markStale(30_000, { fail: true });
    kernel.spawn({ id: "p6", identity: { role: "worker" }, parentProcessId: "gone" });
    kernel.start("p6");
    kernel.markOrphans({ failOrphans: true });
    const moves = kernel.listProcesses().flatMap((record) =>
      record.events
        .filter((e) => e.fromStatus !== undefined && e.toStatus !== undefined && e.fromStatus !== e.toStatus)
        .map((e) => `${record.ref.id}:${e.fromStatus}->${e.toStatus}:${e.type}`)
    );
    expect(seen).toEqual(moves);
    expect(seen.map((move) => move.split(":").slice(0, 2).join(":"))).toEqual([
      "p1:starting->running",
      "p1:running->paused",
      "p1:paused->running",
      "p1:running->hibernating",
      "p1:hibernating->running",
      "p1:running->stopping",
      "p1:stopping->stopped",
      "p2:starting->running",
      "p2:running->killed",
      "p3:starting->running",
      "p3:running->failed",
      "p4:starting->running",
      "p4:running->killed",
      "p5:starting->running",
      "p5:running->failed",
      "p6:starting->running",
      "p6:running->failed"
    ]);
  });
});

describe("a kernel without onTransition (written by hand)", () => {
  it("still has its stops and resumes delivered by createProcessStopSignals, read at each call and every 100 ms", async () => {
    const kernel = withoutOnTransition(createAgentProcessKernel());
    expect(kernel.onTransition).toBeUndefined();
    const signals = createProcessStopSignals(kernel);
    for (const id of ["killed-one", "drained", "preempted-one", "paused-one"]) running(kernel, id);
    const killed = signals.watch("killed-one");
    const drained = signals.watch("drained");
    const preempted = signals.watch("preempted-one");
    const paused = signals.watch("paused-one");

    kernel.kill("killed-one", { reason: "operator kill" });
    expect(killed.stopped()?.code).toBe("killed");
    expect((killed.signal.reason as HarnessSdkError).code).toBe("killed");

    kernel.requestStop("drained", { reason: "drain" });
    preemptProcess(kernel, "preempted-one", "a critical item is starving");
    const t0 = Date.now();
    while (!(drained.signal.aborted && preempted.signal.aborted) && Date.now() - t0 < 1_000) await sleep(10);
    expect(Date.now() - t0).toBeLessThan(500);
    expect((drained.signal.reason as HarnessSdkError).code).toBe("stop_requested");
    expect((preempted.signal.reason as HarnessSdkError).code).toBe("preempted");

    kernel.pause("paused-one", { reason: "operator pause" });
    const change = paused.nextChange();
    kernel.resume("paused-one", { reason: "operator resume" });
    expect(await within(change, 500)).not.toBe("pending");
    expect(paused.stopped()).toBeUndefined();
    expect(paused.signal.aborted).toBe(false);

    // Only status moves are replayed: a heartbeat and an orphan flag (no move) wake no waiter, over two reads.
    kernel.spawn({ id: "quiet-one", identity: { role: "worker" }, parentProcessId: "gone" });
    kernel.start("quiet-one");
    const quiet = signals.watch("quiet-one");
    const unchanged = quiet.nextChange();
    kernel.heartbeat("quiet-one");
    expect(kernel.markOrphans().map((record) => record.ref.id)).toEqual(["quiet-one"]);
    expect(quiet.stopped()).toBeUndefined();
    expect(await within(unchanged, 250)).toBe("pending");
    expect(kernel.getProcess("quiet-one")?.status).toBe("running");

    // The stop's record is the one read when the stop was delivered: a stop request, then a stop before any read.
    running(kernel, "drained-twice");
    const drainedTwice = signals.watch("drained-twice");
    kernel.requestStop("drained-twice", { reason: "drain" });
    kernel.stop("drained-twice", { reason: "drained" });
    expect(drainedTwice.stopped()?.code).toBe("stop_requested");
    expect(drainedTwice.stopped()?.record.status).toBe("stopped");
    signals.dispose();
  });
});
