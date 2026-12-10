import { describe, expect, it } from "vitest";
import { createRetryingModelProvider, isModelTransportFinal } from "./model-retry.js";
import { withCallBudget } from "./testing/call-budget.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type ModelProvider, type ModelRequest } from "./types.js";

/**
 * Wrapping a retrying provider again replaces its policy (no 3 x 3 attempts). The wrapper found the provider to
 * replace through an inherited property, so for a caller's layer built with `Object.create(retrying)` it reached past
 * the layer and dropped it. The managed executor wraps every provider it is given this way. A layer that overrides
 * `generate` or `stream` is now kept, and the wrapper under it is the one policy that retries.
 */
const request = { messages: [{ role: "user", content: "hi" }] } as ModelRequest;
const noSleep = async () => {};

function physical(fail = false) {
  const state = { calls: 0 };
  const provider: ModelProvider = {
    id: "fake:model",
    supports: ["text"],
    async generate() {
      state.calls += 1;
      if (fail) throw Object.assign(new Error("upstream 503"), { status: 503, replaySafe: true });
      return { content: "hello" };
    }
  };
  return { provider, state };
}

function countingLayer(inner: ModelProvider) {
  const layer = { calls: 0, provider: Object.create(inner) as ModelProvider };
  Object.defineProperty(layer.provider, "generate", { value: (r: ModelRequest) => { layer.calls += 1; return inner.generate(r); } });
  return layer;
}

describe("createRetryingModelProvider over a layer of a retrying provider", () => {
  it("keeps withCallBudget: its generate runs and counts the call", async () => {
    const { provider, state } = physical();
    const budgeted = withCallBudget(createRetryingModelProvider(provider), { maxCalls: 1 });
    const rewrapped = createRetryingModelProvider(budgeted, { sleep: noSleep });
    expect((await rewrapped.generate(request)).content).toBe("hello");
    expect(state.calls).toBe(1);
    expect(budgeted.calls).toBe(1);
    await expect(rewrapped.generate(request)).rejects.toThrow(/Live call budget/);
    expect(state.calls).toBe(1);
  });

  it("runs one retry policy: the inner wrapper's attempts, with the layer called once", async () => {
    const { provider, state } = physical(true);
    const layer = countingLayer(createRetryingModelProvider(provider, { maxRetries: 2, sleep: noSleep }));
    const rewrapped = createRetryingModelProvider(layer.provider, { maxRetries: 3, sleep: noSleep });
    const error = await rewrapped.generate(request).catch((e: unknown) => e);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(state.calls).toBe(3);
    expect(layer.calls).toBe(1);
  });

  it("keeps that rule when rebuilt through its physical map (a task gate placed around the layer)", async () => {
    const { provider, state } = physical(true);
    const layer = countingLayer(createRetryingModelProvider(provider, { maxRetries: 2, sleep: noSleep }));
    const rewrapped = createRetryingModelProvider(layer.provider, { maxRetries: 3, sleep: noSleep });
    let gated = 0;
    const rebuilt = rewrapped[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!((child) => ({
      id: child.id,
      supports: child.supports,
      generate: (r) => { gated += 1; return child.generate(r); }
    }));
    await expect(rebuilt.generate(request)).rejects.toThrow(/503/);
    expect(gated).toBe(1);
    expect(layer.calls).toBe(1);
    expect(state.calls).toBe(3);
  });

  it("still replaces the policy of a plain Object.create of a retrying provider (no layer to keep)", async () => {
    const { provider, state } = physical(true);
    const plain = Object.create(createRetryingModelProvider(provider, { maxRetries: 2, sleep: noSleep })) as ModelProvider;
    await expect(createRetryingModelProvider(plain, { maxRetries: 1, sleep: noSleep }).generate(request)).rejects.toThrow(/503/);
    expect(state.calls).toBe(2);
  });
});
