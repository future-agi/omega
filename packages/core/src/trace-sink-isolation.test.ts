import { describe, expect, it, vi } from "vitest";
import { CompositeTraceSink, InMemoryTraceSink, runAgent, traceEvent } from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { TraceEvent, TraceSink } from "./types.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const event = (index: number) => traceEvent("trace_isolation", "run_isolation", "run.checkpointed", { index });

describe("CompositeTraceSink failure isolation", () => {
  it("delivers every run event despite synchronous throws and rejected promises, with value-free failure counts", async () => {
    const first: TraceEvent[] = [], second: TraceEvent[] = [];
    const third = new InMemoryTraceSink();
    const privateDetail = "private-sink-failure-payload";
    const composite = new CompositeTraceSink([
      { record: (item) => { first.push(item); throw new Error(privateDetail); } },
      { record: async (item) => { second.push(item); throw new Error(privateDetail); } },
      third
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const model = scriptedModel({ id: "sink-isolation", turns: ["finished"] });
      const output = await runAgent({ name: "Sink fixture", instructions: "Answer.", model: model.id, tools: [], memory: false },
        "hello", { providers: [model], trace: composite, autoTracing: false });
      expect(output.content).toBe("finished");
      expect(third.events.some((item) => item.kind === "run.finished")).toBe(true);
      expect(first.map((item) => item.id)).toEqual(third.events.map((item) => item.id));
      expect(second.map((item) => item.id)).toEqual(third.events.map((item) => item.id));
      expect(composite.failureCount).toBe(third.events.length * 2);
      expect(typeof composite.failureCount).toBe("number");
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(JSON.stringify(third.events)).not.toContain(privateDetail);
    } finally { warn.mockRestore(); error.mockRestore(); }
  });

  it("preserves per-child event order for overlapping records even when early delivery fails", async () => {
    const release = deferred();
    const reached = deferred();
    const seen: number[][] = [[], [], []];
    const composite = new CompositeTraceSink([
      { record: async (item) => {
        const index = Number(item.data.index);
        seen[0]!.push(index);
        if (index === 1) { reached.resolve(); await release.promise; }
        throw new Error("first observer failed");
      } },
      { record: async (item) => { seen[1]!.push(Number(item.data.index)); throw new Error("second observer failed"); } },
      { record: (item) => { seen[2]!.push(Number(item.data.index)); } }
    ]);
    const first = composite.record(event(1));
    await reached.promise;
    const second = composite.record(event(2));
    await Promise.resolve();
    release.resolve();
    await Promise.all([first, second]);
    expect(seen).toEqual([[1, 2], [1, 2], [1, 2]]);
    expect(composite.failureCount).toBe(4);
    await composite.record(event(3));
    expect(seen).toEqual([[1, 2, 3], [1, 2, 3], [1, 2, 3]]);
    expect(composite.failureCount).toBe(6);
  });

  it("keeps successful delivery awaited, in child order, and forwards the original event unchanged", async () => {
    const release = deferred(), reached = deferred();
    const order: string[] = [];
    const firstStore = new InMemoryTraceSink();
    const secondStore = new InMemoryTraceSink();
    const composite = new CompositeTraceSink([
      { record: async (item) => {
        order.push("start"); reached.resolve(); await release.promise;
        firstStore.record(item); order.push("finish");
      } },
      { record: (item) => { order.push("second"); secondStore.record(item); } }
    ]);
    const input = event(1);
    const before = JSON.stringify(input);
    let finished = false;
    const recording = composite.record(input).then(() => { finished = true; });
    await reached.promise;
    expect(finished).toBe(false);
    expect(secondStore.events).toEqual([]);
    release.resolve(); await recording;
    expect(order).toEqual(["start", "finish", "second"]);
    expect(firstStore.events[0]).toBe(input);
    expect(secondStore.events[0]).toBe(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(composite.failureCount).toBe(0);
  });

  it("retains first-store list semantics and keeps write-only composites write-only", async () => {
    const first = new InMemoryTraceSink(), second = new InMemoryTraceSink();
    const composite = new CompositeTraceSink([first, second]);
    const input = event(1);
    await composite.record(input);
    second.record(event(2));
    expect(await composite.list?.(input.traceId)).toEqual([input]);
    expect(await composite.list?.("absent")).toEqual([]);
    expect(new CompositeTraceSink([{ record: () => undefined }]).list).toBeUndefined();
    expect(new CompositeTraceSink([]).failureCount).toBe(0);
  });

  it("isolates a throwing record getter and never invokes Object.prototype observers", async () => {
    const inherited = vi.fn();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "record");
    const broken = Object.defineProperty({}, "record", { get: () => { throw new Error("getter detail"); } }) as TraceSink;
    const store = new InMemoryTraceSink();
    try {
      Object.defineProperty(Object.prototype, "record", { value: inherited, configurable: true, writable: true });
      const composite = new CompositeTraceSink([broken, {} as TraceSink, store]);
      await composite.record(event(1));
      expect(store.events).toHaveLength(1);
      expect(inherited).not.toHaveBeenCalled();
      expect(composite.failureCount).toBe(2);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "record");
      else Object.defineProperty(Object.prototype, "record", previous);
    }
  });
});
