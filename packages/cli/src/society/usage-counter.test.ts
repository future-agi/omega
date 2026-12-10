import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@omega/core";
import { createUsageCountingProvider } from "./usage-counter.js";

/** A provider that reports fixed usage on generate + on the stream completed event. */
function usageProvider(input: number, output: number): ModelProvider {
  return {
    id: "p",
    supports: ["text", "image"],
    toolResultMedia: ["image"],
    async generate() {
      return { content: "ok", usage: { inputTokens: input, outputTokens: output } };
    },
    async *stream(_req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.delta", content: "ok" };
      yield { kind: "model.stream.completed", response: { content: "ok", usage: { inputTokens: input, outputTokens: output } } };
    }
  };
}

describe("usage-counter (Phase Z society cost)", () => {
  it("sums usage across multiple generate + stream calls", async () => {
    const counting = createUsageCountingProvider(usageProvider(10, 4));
    expect(counting.toolResultMedia).toEqual(["image"]);
    await counting.generate({ messages: [] } as unknown as ModelRequest);
    await counting.generate({ messages: [] } as unknown as ModelRequest);
    // drain a stream call
    for await (const _ of counting.stream!({ messages: [] } as unknown as ModelRequest)) { void _; }
    expect(counting.totals()).toEqual({ inputTokens: 30, outputTokens: 12 }); // 3 calls × (10,4)
  });

  it("treats a provider that reports no usage as zero (absence = unknown, never throws)", async () => {
    const noUsage: ModelProvider = { id: "n", supports: ["text"], async generate() { return { content: "ok" }; } };
    const counting = createUsageCountingProvider(noUsage);
    await counting.generate({ messages: [] } as unknown as ModelRequest);
    expect(counting.totals()).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("does NOT expose stream when the inner provider has none (capability preserved)", () => {
    const noStream: ModelProvider = { id: "n", supports: ["text"], async generate() { return { content: "ok" }; } };
    expect(createUsageCountingProvider(noStream).stream).toBeUndefined();
    expect(createUsageCountingProvider(usageProvider(1, 1)).stream).toBeDefined();
  });
});


describe("usage-counter optional route composition", () => {
  it("forwards route addition, replacement and removal without a stale snapshot", () => {
    const inner: Omit<ModelProvider, "route"> & { route?: NonNullable<ModelProvider["route"]> } = usageProvider(1, 1);
    const wrapped: ModelProvider = createUsageCountingProvider(inner);
    expect(wrapped.route).toBeUndefined();
    expect("route" in wrapped).toBe(false);
    expect(Object.hasOwn(wrapped, "route")).toBe(false);
    const first = { providerId: "fixture", endpointId: "first", modelId: "model-a" };
    inner.route = first;
    expect(wrapped.route).toBe(first);
    expect("route" in wrapped).toBe(true);
    expect(Object.hasOwn(wrapped, "route")).toBe(true);
    expect(Object.keys(wrapped)).toContain("route");
    expect({ ...wrapped }.route).toBe(first);
    const second = { providerId: "fixture", endpointId: "second", modelId: "model-b" };
    inner.route = second;
    expect(wrapped.route).toBe(second);
    delete inner.route;
    expect(wrapped.route).toBeUndefined();
    expect("route" in wrapped).toBe(false);
    expect(Object.hasOwn(wrapped, "route")).toBe(false);
    expect(Object.keys(wrapped)).not.toContain("route");
  });
});
