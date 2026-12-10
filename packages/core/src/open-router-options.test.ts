import { describe, expect, it } from "vitest";
import * as models from "./models.js";
import { modelResponseTelemetry } from "./runtime-model-response-telemetry.js";
import type { JsonObject, ModelRequest, ModelResponse } from "./types.js";

const requestedModel = "openai/gpt-4o-mini";
const answeredModel = "mistralai/mistral-small";
const routing = {
  provider: {
    order: ["Google", "Amazon Bedrock"],
    allowFallbacks: false,
    sort: "latency",
    only: ["Google"],
    ignore: ["Azure"],
    maxPrice: { prompt: 0, completion: 2.5, request: 0.01, image: 0.02 },
    requireParameters: true,
    dataCollection: "deny",
    zdr: true
  },
  models: [requestedModel, answeredModel]
};
const wireProvider = {
  order: ["Google", "Amazon Bedrock"],
  allow_fallbacks: false,
  sort: "latency",
  only: ["Google"],
  ignore: ["Azure"],
  max_price: { prompt: 0, completion: 2.5, request: 0.01, image: 0.02 },
  require_parameters: true,
  data_collection: "deny",
  zdr: true
};
const request: ModelRequest = {
  agent: { id: "routing-test", name: "Routing test", instructions: "Reply briefly.", model: `openrouter:${requestedModel}` },
  messages: [{ role: "user", content: "Hello" }],
  tools: [],
  modalities: ["text"]
};

function recorder(stream = false) {
  const bodies: JsonObject[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    const common = { model: answeredModel, usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } };
    if (stream) {
      const chunk = { ...common, choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: "stop" }] };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({ ...common, choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }] }), {
      headers: { "content-type": "application/json" }
    });
  };
  return { bodies, fetch };
}

function factory(fetch: typeof globalThis.fetch, openRouter: unknown = routing, spec = `openrouter:${requestedModel}`) {
  // The cast also lets malformed JavaScript input reach runtime validation and keeps BASE collection intact.
  const options = { fetch, apiKey: "fixture", env: {}, retry: false, oneKey: false, openRouter };
  return models.createProviderFromModel(spec, options as Parameters<typeof models.createProviderFromModel>[1]);
}

function direct(fetch: typeof globalThis.fetch, baseUrl: string, openRouter: unknown = routing) {
  const options = { id: `openrouter:${requestedModel}`, model: requestedModel, baseUrl, fetch, openRouter };
  return new models.ChatCompletionsCompatibleProvider(options as ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0]);
}

async function completion(provider: ReturnType<typeof factory>): Promise<ModelResponse | undefined> {
  if (provider.stream === undefined) throw new Error("Expected a streaming provider");
  let response: ModelResponse | undefined;
  for await (const event of provider.stream(request)) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response;
}

const invalid: Array<{ name: string; input: unknown; field: string }> = [
  { name: "null options", input: null, field: "openRouter" },
  { name: "array options", input: [], field: "openRouter" },
  { name: "null provider", input: { provider: null }, field: "openRouter.provider" },
  { name: "array provider", input: { provider: [] }, field: "openRouter.provider" },
  { name: "null maxPrice", input: { provider: { maxPrice: null } }, field: "openRouter.provider.maxPrice" },
  { name: "array maxPrice", input: { provider: { maxPrice: [] } }, field: "openRouter.provider.maxPrice" },
  { name: "unknown sort", input: { provider: { sort: "quality" } }, field: "openRouter.provider.sort" },
  { name: "non-string sort", input: { provider: { sort: 1 } }, field: "openRouter.provider.sort" },
  { name: "unknown dataCollection", input: { provider: { dataCollection: "private" } }, field: "openRouter.provider.dataCollection" },
  { name: "null dataCollection", input: { provider: { dataCollection: null } }, field: "openRouter.provider.dataCollection" }
];
for (const field of ["order", "only", "ignore", "models"]) {
  for (const [shape, value] of [["empty", []], ["blank entry", [" \t"]], ["non-string entry", [7]], ["scalar", "Google"], ["sparse", Array(1)]] as const) {
    invalid.push({
      name: `${field} ${shape}`,
      input: field === "models" ? { models: value } : { provider: { [field]: value } },
      field: field === "models" ? "openRouter.models" : `openRouter.provider.${field}`
    });
  }
}
for (const field of ["prompt", "completion", "request", "image"]) {
  for (const [shape, value] of [["negative", -1], ["infinite", Infinity], ["NaN", NaN], ["string", "1"], ["null", null]] as const) {
    invalid.push({ name: `${field} price ${shape}`, input: { provider: { maxPrice: { [field]: value } } }, field: `openRouter.provider.maxPrice.${field}` });
  }
}
for (const field of ["allowFallbacks", "requireParameters", "zdr"]) {
  invalid.push({ name: `${field} non-boolean`, input: { provider: { [field]: "false" } }, field: `openRouter.provider.${field}` });
}

describe("OpenRouter-native routing options", () => {
  it("serializes provider controls in snake_case at the request root", async () => {
    const r = recorder();
    await factory(r.fetch).generate(request);
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]).toMatchObject({ model: requestedModel, provider: wireProvider, models: routing.models });
    expect(r.bodies[0]?.provider).toEqual(wireProvider);
    expect(r.bodies[0]).not.toHaveProperty("openRouter");
    expect(r.bodies[0]).not.toHaveProperty("extra_body");
  });

  it("serializes native fallback models without a provider object", async () => {
    const r = recorder();
    await factory(r.fetch, { models: routing.models }).generate(request);
    expect(r.bodies[0]?.models).toEqual(routing.models);
    expect(r.bodies[0]).not.toHaveProperty("provider");
  });

  it("streams the same routing body and records the model that answered", async () => {
    const r = recorder(true);
    const provider = factory(r.fetch);
    const response = await completion(provider);
    expect(r.bodies[0]).toMatchObject({ provider: wireProvider, models: routing.models, stream: true });
    expect(response?.raw).toMatchObject({ model: answeredModel });
    expect(response).toBeDefined();
    if (response === undefined) throw new Error("Missing completed response");
    expect(modelResponseTelemetry(provider, response)).toMatchObject({ providerName: "openrouter", responseModel: answeredModel });
  });

  it("CONTROL: records the JSON response model through existing telemetry", async () => {
    const r = recorder();
    const provider = factory(r.fetch);
    const response = await provider.generate(request);
    expect(response.raw).toMatchObject({ model: answeredModel });
    expect(modelResponseTelemetry(provider, response)).toMatchObject({
      providerName: "openrouter", responseModel: answeredModel, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 }
    });
  });

  it.each(["price", "throughput", "latency"])("accepts sort %s and preserves explicit false values", async (sort) => {
    const r = recorder();
    await factory(r.fetch, { provider: { sort, allowFallbacks: false, requireParameters: false, zdr: false, dataCollection: "allow" } }).generate(request);
    expect(r.bodies[0]?.provider).toEqual({ sort, allow_fallbacks: false, require_parameters: false, zdr: false, data_collection: "allow" });
  });

  it("omits unspecified provider defaults", async () => {
    const r = recorder();
    await factory(r.fetch, { provider: { order: ["Google"] } }).generate(request);
    expect(r.bodies[0]?.provider).toEqual({ order: ["Google"] });
    expect(r.bodies[0]).not.toHaveProperty("models");
  });

  it.each(["https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1/"])("supports direct compatible construction at %s", async (baseUrl) => {
    const r = recorder();
    await direct(r.fetch, baseUrl).generate(request);
    expect(r.bodies[0]).toMatchObject({ provider: wireProvider, models: routing.models });
  });

  it.each(invalid)("rejects $name before fetch", async ({ input, field }) => {
    const r = recorder();
    await expect(factory(r.fetch, input).generate(request)).rejects.toThrow(field);
    expect(r.bodies).toHaveLength(0);
  });

  it("rejects invalid streaming options before fetch", async () => {
    const r = recorder(true);
    await expect(completion(factory(r.fetch, { models: [] }))).rejects.toThrow("openRouter.models");
    expect(r.bodies).toHaveLength(0);
  });

  it("revalidates caller-mutated prices before a later fetch", async () => {
    const r = recorder();
    const options = { provider: { maxPrice: { prompt: 1 } } };
    const provider = factory(r.fetch, options);
    await provider.generate(request);
    options.provider.maxPrice.prompt = -1;
    await expect(provider.generate(request)).rejects.toThrow("openRouter.provider.maxPrice.prompt");
    expect(r.bodies).toHaveLength(1);
  });

  it.each(["groq:test", "google:test", "deepseek:test", "xai:test", "mistral:test", "openai:test"])("CONTROL: never sends routing options for %s", async (spec) => {
    const r = recorder();
    await factory(r.fetch, routing, spec).generate(request);
    expect(r.bodies[0]).not.toHaveProperty("provider");
    expect(r.bodies[0]).not.toHaveProperty("models");
    expect(r.bodies[0]).not.toHaveProperty("openRouter");
  });

  it("CONTROL: provider id alone cannot enable OpenRouter fields on another endpoint", async () => {
    const r = recorder();
    await direct(r.fetch, "https://compatible.example/v1").generate(request);
    expect(r.bodies[0]).not.toHaveProperty("provider");
    expect(r.bodies[0]).not.toHaveProperty("models");
  });

  it("CONTROL: ignores malformed OpenRouter options on other endpoints", async () => {
    const r = recorder();
    await direct(r.fetch, "https://compatible.example/v1", { provider: { sort: "invalid" } }).generate(request);
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]).not.toHaveProperty("provider");
  });

  it("CONTROL: leaves unconfigured OpenRouter requests unchanged", async () => {
    const r = recorder();
    const provider = models.createProviderFromModel(`openrouter:${requestedModel}`, { fetch: r.fetch, env: {}, apiKey: "fixture", retry: false, oneKey: false });
    await provider.generate(request);
    expect(r.bodies[0]).not.toHaveProperty("provider");
    expect(r.bodies[0]).not.toHaveProperty("models");
  });
});
