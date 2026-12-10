import { describe, expect, it } from "vitest";
import { modelRouter } from "./framework.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import { collectModelStream, type StreamingModelProvider } from "./streaming.js";
import { scriptedModel } from "./testing/scripted-model.js";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./types.js";

const request: ModelRequest = {
  agent: { id: "router-shape-agent", name: "Router shape", instructions: "Answer briefly.", model: "model-router", tools: [] },
  messages: [{ role: "user", content: "Return the marker." }],
  tools: [],
  modalities: ["text"]
};

function innerProvider(id = "inner") {
  return scriptedModel({
    id,
    stream: true,
    billing: "free",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 8 },
    turns: [{ content: "INNER_RESULT", usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } }]
  });
}

// `provider` is an ordinary member of this valid ModelProvider, not a router route descriptor.
// The prototype method also needs its original receiver; spreading the instance loses behavior.
class TransformProvider implements ModelProvider {
  readonly id = "transform";
  readonly supports = ["text"] as const;
  readonly billing = "free" as const;
  readonly honorsMaxOutputTokens = true;
  readonly hardBudget = { estimateInputTokens: () => 8 };
  generateCalls = 0;

  constructor(readonly provider: ModelProvider) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.generateCalls += 1;
    const response = await this.provider.generate(request);
    return { ...response, content: "TRANSFORMED_RESULT" };
  }
}

class StreamingTransformProvider extends TransformProvider implements StreamingModelProvider {
  streamCalls = 0;

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.streamCalls += 1;
    for await (const event of this.provider.stream!(request)) {
      if (event.kind === "model.stream.delta") {
        yield { ...event, content: "STREAM_TRANSFORMED_RESULT" };
      } else if (event.kind === "model.stream.completed" && event.response !== undefined) {
        yield { ...event, response: { ...event.response, content: "STREAM_TRANSFORMED_RESULT" } };
      } else {
        yield event;
      }
    }
  }
}

function expectSelected(response: ModelResponse, providerId: string) {
  expect(response.raw).toMatchObject({
    modelRouter: {
      routerId: "model-router",
      providerId,
      candidateProviderIds: [providerId],
      rankedProviderIds: [providerId]
    }
  });
}

function mappedRouter(router: ModelProvider, mapped: ModelProvider[], dispatched: string[]) {
  return router[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!((provider) => {
    mapped.push(provider);
    return {
      id: provider.id,
      supports: provider.supports,
      async generate(request) {
        dispatched.push(provider.id);
        return provider.generate(request);
      }
    };
  });
}

describe("modelRouter provider-shape normalization", () => {
  it("control: still accepts a plain provider without a provider member", async () => {
    const inner = innerProvider();
    const response = await modelRouter({ providers: [inner] }).generate(request);
    expect(response.content).toBe("INNER_RESULT");
    expect(inner.calls).toBe(1);
    expectSelected(response, inner.id);
  });

  it("control: still accepts an explicit route wrapping a decorator", async () => {
    const inner = innerProvider();
    const custom = new TransformProvider(inner);
    const response = await modelRouter({ providers: [{ provider: custom }] }).generate(request);
    expect(response.content).toBe("TRANSFORMED_RESULT");
    expect(custom.generateCalls).toBe(1);
    expect(inner.calls).toBe(1);
    expectSelected(response, custom.id);
  });

  it("calls a direct class provider rather than its coincidentally named provider member", async () => {
    const inner = innerProvider();
    const custom = new TransformProvider(inner);
    const response = await modelRouter({ providers: [custom] }).generate(request);
    expect(response.content).toBe("TRANSFORMED_RESULT");
    expect(custom.generateCalls).toBe(1);
    expect(inner.calls).toBe(1);
    expect(inner.requests[0]?.metadata?.modelRouter).toMatchObject({ providerId: "transform" });
    expectSelected(response, custom.id);
  });

  it.each([false, true])("keeps a generate-only decorator when streaming (streamLive=%s)", async (streamLive) => {
    const inner = innerProvider();
    const custom = new TransformProvider(inner);
    const router = modelRouter({ providers: [custom], streamLive });
    const events: ModelStreamEvent[] = [];
    const response = await collectModelStream(router.stream!(request), { onEvent: (event) => { events.push(event); } });
    expect(response.content).toBe("TRANSFORMED_RESULT");
    expect(custom.generateCalls).toBe(1);
    expect(inner.calls).toBe(1);
    expect(events.map((event) => event.kind)).toEqual(["model.stream.completed"]);
    expect(events[0]?.metadata?.providerId).toBe("transform");
    expectSelected(response, custom.id);
  });

  it.each([false, true])("keeps a class provider's stream and identity (streamLive=%s)", async (streamLive) => {
    const inner = innerProvider();
    const custom = new StreamingTransformProvider(inner);
    const router = modelRouter({ providers: [custom], streamLive });
    const events: ModelStreamEvent[] = [];
    const response = await collectModelStream(router.stream!(request), { onEvent: (event) => { events.push(event); } });
    expect(response.content).toBe("STREAM_TRANSFORMED_RESULT");
    expect(custom.streamCalls).toBe(1);
    expect(custom.generateCalls).toBe(0);
    expect(inner.calls).toBe(1);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content)).toEqual(["STREAM_TRANSFORMED_RESULT"]);
    expect(events.map((event) => event.metadata?.providerId)).toEqual(["transform", "transform", "transform"]);
    expectSelected(response, custom.id);
  });

  it("maps the original class provider and invokes the mapped wrapper", async () => {
    const inner = innerProvider();
    const custom = new TransformProvider(inner);
    const mapped: ModelProvider[] = [];
    const dispatched: string[] = [];
    const router = mappedRouter(modelRouter({ providers: [custom] }), mapped, dispatched);
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toBe(custom);
    const response = await router.generate(request);
    expect(response.content).toBe("TRANSFORMED_RESULT");
    expect(dispatched).toEqual(["transform"]);
    expect(custom.generateCalls).toBe(1);
    expect(inner.calls).toBe(1);
    expectSelected(response, custom.id);
  });

  it.each(["generate", "stream"] as const)("keeps the decorator under a real hard spend budget (%s)", async (method) => {
    const inner = innerProvider();
    const custom = new StreamingTransformProvider(inner);
    const reservedProviderIds: string[] = [];
    const ledger = createSpendBudgetLedger({
      policy: { maxRunTokens: 100, reserveOutputTokens: 8 },
      onReserve: (reservation) => { reservedProviderIds.push(reservation.providerId); }
    });
    const router = createSpendBudgetedModelProvider(modelRouter({ providers: [custom] }), ledger);
    const response = method === "generate"
      ? await router.generate(request)
      : await collectModelStream(router.stream!(request));
    expect(response.content).toBe(method === "generate" ? "TRANSFORMED_RESULT" : "STREAM_TRANSFORMED_RESULT");
    expect(reservedProviderIds).toEqual(["transform"]);
    expect(custom.generateCalls).toBe(method === "generate" ? 1 : 0);
    expect(custom.streamCalls).toBe(method === "stream" ? 1 : 0);
    expect(inner.calls).toBe(1);
    expect(inner.requests[0]?.maxOutputTokens).toBe(8);
    expect(ledger.snapshot().totalTokens).toBe(3);
    expect(ledger.reservedSnapshot().totalTokens).toBe(0);
    expectSelected(response, custom.id);
  });

  it.each([false, true])("control: keeps explicit route hints and modality filtering (mapped=%s)", async (mapPhysical) => {
    const excluded = innerProvider("excluded");
    const expensive = innerProvider("expensive");
    const inner = innerProvider();
    const custom = new TransformProvider(inner);
    const router = modelRouter({
      policy: { id: "hinted", priorityWeight: 1, costWeight: 1, latencyWeight: 1, qualityWeight: 1 },
      providers: [
        { provider: excluded, priority: 100, quality: 100, modalities: ["image"] },
        { provider: expensive, priority: 20, cost: 100, latencyMs: 100, quality: 20 },
        { provider: custom, priority: 10, cost: 2, latencyMs: 3, quality: 10, modalities: ["text"] }
      ]
    });
    const mapped: ModelProvider[] = [];
    const dispatched: string[] = [];
    const active = mapPhysical ? mappedRouter(router, mapped, dispatched) : router;
    const response = await active.generate(request);
    expect(response.content).toBe("TRANSFORMED_RESULT");
    expect(response.raw).toMatchObject({
      modelRouter: {
        providerId: "transform",
        policyId: "hinted",
        candidateProviderIds: ["expensive", "transform"],
        rankedProviderIds: ["transform", "expensive"]
      }
    });
    expect(active.supports).toEqual(["text"]);
    expect(excluded.calls).toBe(0);
    expect(expensive.calls).toBe(0);
    expect(custom.generateCalls).toBe(1);
    expect(inner.calls).toBe(1);
    if (mapPhysical) {
      expect(mapped).toEqual([excluded, expensive, custom]);
      expect(dispatched).toEqual(["transform"]);
    }
  });
});
