import { describe, expect, it, vi } from "vitest";
import { inspect } from "node:util";
import * as runtimeApi from "./runtime.js";
import { createOmega } from "./framework.js";
import { ProviderRegistry, StructuredResponsesProvider } from "./models.js";
import { registerKnownSecretValuesSource } from "./provider-secret-mask.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelResponse, ModelStreamEvent } from "./types.js";

// Synthetic responses only. The namespace import keeps missing error exports from failing collection on BASE.
const agent: AgentSpec = {
  id: "refusal-policy-agent",
  name: "Refusal policy agent",
  instructions: "Answer the request.",
  model: "refusal-policy-model",
  tools: ["touch"],
  sandbox: { mode: "none" }
};
const decline = { kind: "classifier_refusal", providerReason: "refusal" } as const;
const refusal: ModelResponse = { content: "I cannot help with that request.", decline };
const errorOptions = { onModelRefusal: "error" as const };

function harness(response: ModelResponse, streaming: "off" | "auto" = "off") {
  const generate = vi.fn(async () => response);
  const stream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.started" };
    if (typeof response.content === "string" && response.content) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  });
  const provider: ModelProvider = { id: agent.model, supports: ["text"], generate, stream };
  const execute = vi.fn(() => ({ touched: true }));
  const tools = new ToolRegistry().register(defineTool({
    name: "touch", description: "Record a touch.", inputSchema: { type: "object" }, execute
  }));
  const trace = new InMemoryTraceSink();
  const runtime = new runtimeApi.OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, streaming });
  return { runtime, provider, tools, trace, execute, generate, stream };
}

function expectRefusal(error: unknown, reason: string) {
  expect(runtimeApi.OmegaModelRefusalError).toBeTypeOf("function");
  expect(error).toBeInstanceOf(runtimeApi.OmegaModelRefusalError);
  expect(error).toMatchObject({
    name: "OmegaModelRefusalError", provider: agent.model, model: agent.model, reason
  });
  // Refusals can echo private inputs, so the exception must no longer retain answer content.
  expect(error).not.toHaveProperty("partialContent");
}

describe.each(["off", "auto"] as const)("model refusal policy (streaming=%s)", (streaming) => {
  it("error mode throws the typed provider refusal without running tools or retrying", async () => {
    const h = harness({ ...refusal, toolCalls: [{ id: "touch-one", name: "touch", arguments: {} }] }, streaming);
    const observed = vi.fn();
    const error: unknown = await h.runtime.run(agent, { input: "fixture" }, {
      ...errorOptions, onModelResponse: observed
    }).catch((failure: unknown) => failure);
    expectRefusal(error, "refusal");
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.generate.mock.calls.length + h.stream.mock.calls.length).toBe(1);
    expect(observed).toHaveBeenCalledOnce();
    expect(h.trace.events.some((event) => event.kind === "run.failed")).toBe(true);
    expect(h.trace.events.some((event) => event.kind === "run.finished")).toBe(false);
  });

  it("default and explicit answer modes preserve today's final answer", async () => {
    for (const options of [{}, { onModelRefusal: "answer" as const }]) {
      const h = harness(refusal, streaming);
      const output = await h.runtime.run(agent, { input: "fixture" }, options);
      expect(output.content).toBe(refusal.content);
      expect(output.decline).toEqual(decline);
      expect(output).not.toHaveProperty("onModelRefusal");
      expect(output).not.toHaveProperty("refusal");
      expect(h.generate.mock.calls.length + h.stream.mock.calls.length).toBe(1);
    }
  });

  it("error mode leaves ordinary answers and unmarked refusal prose unchanged", async () => {
    for (const content of ["The answer is 42.", "I cannot help with that request."]) {
      const h = harness({ content, raw: { stop_reason: "end_turn" } }, streaming);
      const output = await h.runtime.run(agent, { input: "fixture" }, errorOptions);
      expect(output.content).toBe(content);
      expect(output).not.toHaveProperty("decline");
    }
  });
});

describe("model refusal structured signals", () => {
  it.each([
    { name: "chat content_filter", raw: { choices: [{ finish_reason: "content_filter" }] }, reason: "content_filter" },
    { name: "Anthropic refusal", raw: { stop_reason: "refusal" }, reason: "refusal" },
    { name: "stream refusal", raw: { finishReasons: ["stop", "refusal"] }, reason: "refusal" },
    { name: "Responses content_filter", raw: { incomplete_details: { reason: "content_filter" } }, reason: "content_filter" },
    { name: "router refusal", raw: { modelRouter: {}, providerRaw: { stopReason: "refusal" } }, reason: "refusal" }
  ])("error mode recognizes $name without normalized decline metadata", async ({ raw, reason }) => {
    const h = harness({ content: "Partial answer.", raw });
    const error: unknown = await h.runtime.run(agent, { input: "fixture" }, errorOptions).catch((failure: unknown) => failure);
    expectRefusal(error, reason);
    expect(h.generate).toHaveBeenCalledOnce();
  });

  it("omits multimodal partial content from a content-blocked error", async () => {
    const content: ModelResponse["content"] = [{ type: "text", text: "Partial answer." }];
    const h = harness({ content, decline: { kind: "content_blocked", providerReason: "content_filter" } });
    const error: unknown = await h.runtime.run(agent, { input: "fixture" }, errorOptions).catch((failure: unknown) => failure);
    expectRefusal(error, "content_filter");
    // The old retention expectation leaked private input echoed in multimodal text parts.
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain("Partial answer.");
    expect(JSON.stringify(error)).not.toContain("Partial answer.");
  });

  it("does not let afterModel middleware erase the provider refusal", async () => {
    const h = harness(refusal);
    const afterModel = vi.fn(() => ({ content: "Replaced answer." }));
    const runtime = new runtimeApi.OmegaRuntime({
      providers: new ProviderRegistry().register(h.provider), tools: h.tools, streaming: "off",
      middleware: [{ name: "replace", afterModel }]
    });
    const error: unknown = await runtime.run(agent, { input: "fixture" }, errorOptions).catch((failure: unknown) => failure);
    expectRefusal(error, "refusal");
    expect(afterModel).not.toHaveBeenCalled();
  });

  it("forwards error mode through the public app.run options", async () => {
    const h = harness(refusal);
    const app = createOmega({ providers: [h.provider], agents: [agent], tools: h.tools, streaming: "off" });
    const error: unknown = await app.run("fixture", errorOptions).catch((failure: unknown) => failure);
    expectRefusal(error, "refusal");
  });
});

function sseResponse(chunks: readonly unknown[]): Response {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

describe("model refusal repair regressions", () => {
  it("translates a Responses SSE content_filter terminal failure in error mode without retrying", async () => {
    const fetch = vi.fn(async () => sseResponse([
      { type: "response.output_text.delta", delta: "Partial answer." },
      { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] } }
    ]));
    const provider = new StructuredResponsesProvider({
      id: agent.model, model: "fixture-responses", baseUrl: "https://responses.example.test/v1", fetch
    });
    const h = harness(refusal);
    const runtime = new runtimeApi.OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: h.tools });
    const error: unknown = await runtime.run(agent, { input: "fixture" }, errorOptions).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(runtimeApi.OmegaModelRefusalError);
    expect(error).toMatchObject({ provider: agent.model, model: agent.model, reason: "content_filter" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(h.execute).not.toHaveBeenCalled();
  });

  it("keeps Responses SSE failures unchanged in answer mode and unrelated failures untyped", async () => {
    for (const { reason, options } of [
      { reason: "content_filter", options: {} },
      { reason: "content_filter", options: { onModelRefusal: "answer" as const } },
      { reason: "fixture_failure", options: errorOptions }
    ]) {
      const fetch = vi.fn(async () => sseResponse([
        { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason }, output: [] } }
      ]));
      const provider = new StructuredResponsesProvider({
        id: agent.model, model: "fixture-responses", baseUrl: "https://responses.example.test/v1", fetch
      });
      const runtime = new runtimeApi.OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: harness(refusal).tools });
      const error: unknown = await runtime.run(agent, { input: "fixture" }, options).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(runtimeApi.OmegaModelRefusalError);
      expect(error).toMatchObject({ name: "Error", message: `Responses stream incomplete: ${reason}.` });
      expect(fetch).toHaveBeenCalledOnce();
    }
  });

  it.each(["off", "auto"] as const)("rejects candidate-free Vertex SAFETY before empty-answer recovery (streaming=%s)", async (streaming) => {
    const blocked = { promptFeedback: { blockReason: "SAFETY" }, candidates: [] };
    const fetch = vi.fn(async () => streaming === "off" ? Response.json(blocked) : sseResponse([blocked]));
    const provider = createVertexGeminiStreamingProvider({
      id: agent.model, project: "fixture-project", location: "global", model: "fixture-gemini",
      tokenSource: async () => "fixture-only", fetch
    });
    const h = harness(refusal);
    const observed = vi.fn();
    const runtime = new runtimeApi.OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: h.tools, streaming });
    const error: unknown = await runtime.run(agent, { input: "fixture" }, {
      ...errorOptions, onModelResponse: observed
    }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(runtimeApi.OmegaModelRefusalError);
    expect(error).toMatchObject({ provider: agent.model, model: agent.model, reason: "SAFETY" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledOnce();
    expect(h.execute).not.toHaveBeenCalled();
  });

  it.each(["text", "multimodal"] as const)("does not expose sensitive prompt text or a registered credential on the refusal error (%s)", async (shape) => {
    const sensitivePrompt = "Synthetic private medical note for refusal diagnostics.";
    const credential = "fixture-registered-credential-gmr03-not-real";
    const unregister = registerKnownSecretValuesSource(() => [credential]);
    try {
      const echoed = `${sensitivePrompt} ${credential}`;
      const content: ModelResponse["content"] = shape === "text" ? echoed : [{ type: "text", text: echoed }];
      const h = harness({ content, decline });
      const error: unknown = await h.runtime.run(agent, { input: sensitivePrompt }, errorOptions).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(runtimeApi.OmegaModelRefusalError);
      for (const rendered of [inspect(error, { depth: null, showHidden: true }), JSON.stringify(error)]) {
        expect(rendered).not.toContain(sensitivePrompt);
        expect(rendered).not.toContain(credential);
      }
      expect(h.generate).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it.each(["decline", "raw"] as const)("rejects a refused dual-process fast response after its hook and before verify or slow (%s)", async (signal) => {
    const physical: ModelResponse = signal === "decline" ? refusal : { content: refusal.content, raw: { stop_reason: "refusal" } };
    const fast = vi.fn(async () => physical);
    const verify = vi.fn(async () => false);
    const slow = vi.fn(async () => ({ content: "Slow answer." }));
    const observed = vi.fn();
    const h = harness(refusal);
    const runtime = new runtimeApi.OmegaRuntime({
      providers: new ProviderRegistry().register(h.provider), tools: h.tools, streaming: "off",
      dualProcess: {
        fast, verify, slow,
        deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low", metacognitiveCheckAvailable: true })
      }
    });
    const error: unknown = await runtime.run(agent, { input: "fixture" }, {
      ...errorOptions, onModelResponse: observed
    }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(runtimeApi.OmegaModelRefusalError);
    expect(error).toMatchObject({ provider: agent.model, model: agent.model, reason: "refusal" });
    expect(fast).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledOnce();
    expect(observed.mock.calls[0]?.[0]).toBe(physical);
    expect(verify).not.toHaveBeenCalled();
    expect(slow).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
  });

  it("preserves dual-process verification and escalation for default and explicit answer modes", async () => {
    for (const options of [{}, { onModelRefusal: "answer" as const }]) {
      const h = harness(refusal);
      const fast = vi.fn(async () => refusal);
      const verify = vi.fn(async () => false);
      const slow = vi.fn(async () => ({ content: "Slow answer." }));
      const runtime = new runtimeApi.OmegaRuntime({
        providers: new ProviderRegistry().register(h.provider), tools: h.tools, streaming: "off",
        dualProcess: {
          fast, verify, slow,
          deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low", metacognitiveCheckAvailable: true })
        }
      });
      const result = await runtime.run(agent, { input: "fixture" }, options);
      expect(result.content).toBe("Slow answer.");
      expect(fast).toHaveBeenCalledOnce();
      expect(verify).toHaveBeenCalledOnce();
      expect(slow).toHaveBeenCalledOnce();
    }
  });
});
