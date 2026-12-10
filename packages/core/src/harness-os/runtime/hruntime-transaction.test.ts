import { describe, expect, it } from "vitest";
import { createAgentProcessKernel, type AgentProcessKernelOptions, type AgentProcessKernelSnapshot } from "../../harness-os-process-kernel.js";
import { createDurableProcessKernel, loadProcessKernel, type AgentProcessKernelSnapshotStore } from "./durable-process-kernel.js";

function fixture(options: AgentProcessKernelOptions = {}) {
  let snapshot: AgentProcessKernelSnapshot | undefined;
  let failure = "";
  let inspect: (() => void) | undefined;
  const store: AgentProcessKernelSnapshotStore = {
    loadSnapshot: () => {
      if (failure === "unreadable") throw new Error("fixture-unreadable");
      return snapshot === undefined ? undefined : structuredClone(snapshot);
    },
    saveSnapshot: (next) => {
      inspect?.();
      if (failure === "before" || failure === "unreadable") throw new Error("fixture-before");
      snapshot = structuredClone(next);
      if (failure === "after") throw new Error("fixture-after");
    }
  };
  const inner = createAgentProcessKernel({ now: () => 1_000, ...options });
  const kernel = createDurableProcessKernel(inner, store);
  kernel.spawn({ id: "job", identity: { role: "worker" } });
  return { kernel, inner, store, fail: (phase: string) => { failure = phase; }, inspect: (fn?: () => void) => { inspect = fn; } };
}

describe("HR-F1 staged process mutation publication", () => {
  it("keeps live state and original subscribers unchanged until save returns", () => {
    const { kernel, inner, store, inspect } = fixture();
    const events: string[] = [];
    const remove = inner.onTransition!((event) => {
      expect(store.loadSnapshot()?.processes[0]?.status).toBe(event.to);
      events.push(event.to);
    });
    inspect(() => { expect(inner.getProcess("job")?.status).toBe("starting"); expect(events).toEqual([]); });
    kernel.start("job");
    inspect();
    expect(events).toEqual(["running"]);
    remove();
    kernel.pause("job");
    expect(events).toEqual(["running"]);
    expect(inner.getProcess("job")?.status).toBe("paused");
  });

  it("does not reserve a rejected spend sourceId and counts its eventual retry exactly once", () => {
    const { kernel, fail, store } = fixture();
    kernel.start("job");
    fail("before");
    expect(() => kernel.recordSpend("job", { sourceId: "receipt", tokens: 7 })).toThrow("fixture-before");
    expect(kernel.getProcess("job")?.spend.tokens).toBe(0);
    fail("");
    kernel.recordSpend("job", { sourceId: "receipt", tokens: 7 });
    kernel.recordSpend("job", { sourceId: "receipt", tokens: 7 });
    const reopened = loadProcessKernel({ snapshotStore: store, now: () => 1_000 });
    reopened.recordSpend("job", { sourceId: "receipt", tokens: 7 });
    expect(reopened.getProcess("job")?.spend.tokens).toBe(7);
    expect(reopened.getEvents("job").filter((event) => event.type === "spend_recorded")).toHaveLength(1);
  });

  it("stages preempt exactly like pause and publishes no rejected transition", () => {
    const { kernel, fail } = fixture();
    kernel.start("job");
    const transitions: string[] = [];
    kernel.onTransition!((event) => transitions.push(event.to));
    fail("before");
    expect(() => kernel.preempt("job", "pressure")).toThrow("fixture-before");
    expect(kernel.getProcess("job")?.status).toBe("running");
    expect(transitions).toEqual([]);
    fail("");
    kernel.preempt("job", "pressure");
    expect(transitions).toEqual(["paused"]);
    expect(kernel.getEvents("job").at(-1)?.metadata).toMatchObject({ preempted: true });
  });

  it("preserves the injected clock, stale threshold and default policy across transactions", () => {
    let now = 1_000;
    const { kernel, store } = fixture({ now: () => now, staleAfterMs: 10, defaultPolicy: { killOnBudgetExceeded: true } });
    kernel.spawn({ id: "budgeted", identity: { role: "worker" }, budget: { maxTokens: 1 } });
    kernel.start("budgeted");
    kernel.start("job");
    now += 20;
    expect(kernel.markStale().map((record) => record.ref.id)).toEqual(["job", "budgeted"]);
    kernel.recordSpend("budgeted", { tokens: 2 });
    expect(kernel.getProcess("budgeted")).toMatchObject({ status: "killed", spend: { wallMs: 20 } });
    expect(store.loadSnapshot()?.capturedAt).toBe(new Date(now).toISOString());
  });

  it("reconciles a confirmed post-publication error before rethrowing it", () => {
    const { kernel, fail, store } = fixture();
    const seen: string[] = [];
    kernel.onTransition!((event) => {
      expect(store.loadSnapshot()?.processes[0]?.status).toBe(event.to);
      seen.push(event.to);
    });
    fail("after");
    expect(() => kernel.start("job")).toThrow("fixture-after");
    expect(kernel.getProcess("job")?.status).toBe("running");
    expect(seen).toEqual(["running"]);
    fail("");
    kernel.heartbeat("job");
    expect(store.loadSnapshot()?.processes[0]?.events.filter((event) => event.type === "started")).toHaveLength(1);
  });

  it("quarantines reads and mutations when publication cannot be reconciled", () => {
    const { kernel, fail } = fixture();
    fail("unreadable");
    expect(() => kernel.start("job")).toThrow("fixture-before");
    fail("");
    expect(() => kernel.getProcess("job")).toThrow(/quarantin|reopen/i);
    expect(() => kernel.start("job")).toThrow(/quarantin|reopen/i);
  });

  it("allows subscriber re-entry only after the first snapshot is committed", () => {
    const { kernel, store } = fixture();
    kernel.onTransition!((event) => {
      if (event.to === "running") {
        expect(store.loadSnapshot()?.processes[0]?.status).toBe("running");
        kernel.pause("job");
      }
    });
    kernel.start("job");
    expect(kernel.getProcess("job")?.status).toBe("paused");
    expect(store.loadSnapshot()?.processes[0]?.status).toBe("paused");
  });

  it("rejects a reentrant mutation from the snapshot store without publishing it", () => {
    const { kernel, inspect, store } = fixture();
    inspect(() => { expect(() => kernel.start("job")).toThrow(/transaction|reentrant/i); });
    kernel.start("job");
    expect(store.loadSnapshot()?.processes[0]?.events.map((event) => event.type)).toEqual(["spawned", "started"]);
  });
});
