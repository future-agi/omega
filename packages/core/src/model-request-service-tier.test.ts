import { describe, expect, it } from "vitest";
import {
  createProviderFromModel,
  createRetryingModelProvider,
  type ModelProvider,
  type ModelRequest,
  modelRequestServiceTier,
  modelResponseServiceTier,
  OpenAIResponsesAdaptiveProvider,
} from "./index.js";

const request: ModelRequest = {
  agent: { id: "chat", name: "Chat", model: "gpt-5.4", instructions: "Answer." },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};

/** Answers every request and keeps the `service_tier` each one named. */
function recorder() {
  const asked: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    asked.push((JSON.parse(String(init?.body)) as { service_tier?: unknown }).service_tier);
    const text = { type: "output_text", text: "ok", annotations: [] };
    const message = { id: "m", type: "message", status: "completed", role: "assistant" };
    return Response.json({
      id: "r",
      object: "response",
      status: "completed",
      model: "gpt-5.4",
      output: [{ ...message, content: [text] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  };
  return { asked, fetch };
}

const openai = (fetch: typeof globalThis.fetch, env: Record<string, string> = {}): ModelProvider =>
  createProviderFromModel("openai:gpt-5.4", { apiKey: "test-key", env, fetch });

it("a streamed answer names the tier that served it in `raw`, as an unstreamed one does, asked for or not", async () => {
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  const done = { id: "r", object: "response", status: "completed", model: "gpt-5.4", output: [] };
  const event = {
    type: "response.completed",
    response: { ...done, service_tier: "priority", usage },
  };
  const fetch: typeof globalThis.fetch = async () =>
    new Response(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  const provider = openai(fetch, { OPENAI_BASE_URL: "https://proxy.example/v1" });
  const raws: unknown[] = [];
  for await (const sent of provider.stream!(request))
    if (sent.kind === "model.stream.completed") raws.push(sent.response.raw);
  expect(raws).toMatchObject([{ service_tier: "priority" }]);
});

describe("the service tier a provider says it will ask for", () => {
  it.each([
    ["OpenAI's own API", {}, {}, undefined],
    ["a request for standard speed", {}, { speed: "standard" }, "default"],
    ["a request for fast speed", {}, { speed: "fast" }, "priority"],
    ["another server", { OPENAI_BASE_URL: "https://proxy.example/v1" }, {}, undefined],
  ] as const)("%s: the tier it says is the tier it sends", async (_name, env, extra, tier) => {
    const { asked, fetch } = recorder();
    const provider = openai(fetch, env);
    const sent = { ...request, ...extra };
    expect(modelRequestServiceTier(provider, sent)).toBe(tier);
    await provider.generate(sent);
    expect(asked).toEqual([tier]);
  });

  it("says none under a hard spend budget either, when the request names none", () => {
    const provider = openai(recorder().fetch);
    provider.hardBudget?.estimateInputTokens(request);
    expect(modelRequestServiceTier(provider, request)).toBeUndefined();
  });

  it("says the tier the provider was made with", async () => {
    const { asked, fetch } = recorder();
    const provider = createProviderFromModel("openai:gpt-5.4", {
      apiKey: "test-key",
      env: {},
      fetch,
      providerDefaults: { serviceTier: "priority" },
    });
    expect(modelRequestServiceTier(provider, request)).toBe("priority");
    await provider.generate(request);
    expect(asked).toEqual(["priority"]);
  });

  it("is kept by a wrapper, given by the adaptive provider, and absent on a provider with no tiers", () => {
    const { fetch } = recorder();
    const fast: ModelRequest = { ...request, speed: "fast" };
    expect(modelRequestServiceTier(createRetryingModelProvider(openai(fetch)), fast)).toBe(
      "priority",
    );
    const options = { id: "own", model: "gpt-5.4", apiKey: "test-key", fetch };
    const adaptive = (apiMode: "responses" | "chat"): ModelProvider =>
      new OpenAIResponsesAdaptiveProvider({
        ...options,
        apiMode,
        baseUrl: "https://api.openai.com/v1",
      });
    expect(modelRequestServiceTier(adaptive("responses"), fast)).toBe("priority");
    expect(modelRequestServiceTier(adaptive("chat"), fast)).toBeUndefined();
    const claude = createProviderFromModel("anthropic:claude-sonnet-5", {
      apiKey: "test-key",
      env: {},
    });
    expect(modelRequestServiceTier(claude, request)).toBeUndefined();
    expect(modelRequestServiceTier(claude, { ...request, speed: "standard" })).toBeUndefined();
    expect(modelRequestServiceTier(claude, { ...request, speed: "fast" })).toBe("fast");
  });
});

describe("the service tier an answer says served it", () => {
  it.each([
    ["OpenAI's tier", { service_tier: "priority" }, "priority"],
    ["Anthropic's speed", { usage: { speed: "fast", service_tier: "standard" } }, "fast"],
    ["Anthropic's standard speed", { usage: { speed: "standard" } }, "standard"],
    ["a tier inside a router's answer", { providerRaw: { service_tier: "default" } }, "default"],
    ["a speed that is no tier", { usage: { speed: "310 tokens per second" } }, undefined],
    ["none", { usage: {} }, undefined],
    ["a tier that is not text", { service_tier: 1 }, undefined],
  ] as const)("%s", (_name, raw, tier) => {
    expect(modelResponseServiceTier({ raw })).toBe(tier);
  });

  it("is read from no answer, and from none that contains itself, without an error", () => {
    const loop: { providerRaw?: unknown } = {};
    loop.providerRaw = loop;
    for (const raw of [undefined, null, "text", loop])
      expect(modelResponseServiceTier({ raw })).toBeUndefined();
  });
});
