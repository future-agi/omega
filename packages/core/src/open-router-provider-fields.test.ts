import { describe, expect, it } from "vitest";
import * as models from "./models.js";
import { openRouterBody } from "./open-router-options.js";
import type { JsonObject, ModelRequest } from "./types.js";

// Provider-selection fields documented at https://openrouter.ai/docs/guides/routing/provider-selection.
const baseUrl = "https://openrouter.ai/api/v1";
const requestedModel = "openai/gpt-4o-mini";
const quantizations = ["int4", "int8", "fp4", "mxfp4", "nvfp4", "fp6", "fp8", "mxfp8", "fp16", "bf16", "fp32", "unknown"];
const request: ModelRequest = {
  agent: { id: "provider-fields-test", name: "Provider fields test", instructions: "Reply briefly.", model: `openrouter:${requestedModel}` },
  messages: [{ role: "user", content: "Hello" }],
  tools: [],
  modalities: ["text"]
};

function recorder() {
  const bodies: JsonObject[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    return new Response(JSON.stringify({
      model: requestedModel,
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }]
    }), { headers: { "content-type": "application/json" } });
  };
  return { bodies, fetch };
}

function factory(fetch: typeof globalThis.fetch, openRouter: unknown) {
  // The cast lets malformed JavaScript input reach runtime validation.
  const options = { fetch, apiKey: "fixture", env: {}, retry: false, oneKey: false, openRouter };
  return models.createProviderFromModel(`openrouter:${requestedModel}`, options as Parameters<typeof models.createProviderFromModel>[1]);
}

async function sentProvider(provider: unknown): Promise<unknown> {
  const r = recorder();
  await factory(r.fetch, { provider }).generate(request);
  expect(r.bodies).toHaveLength(1);
  return r.bodies[0]?.provider;
}

const invalid: Array<{ name: string; provider: unknown; message: string }> = [
  { name: "quantizations empty", provider: { quantizations: [] }, message: "openRouter.provider.quantizations" },
  { name: "quantizations unknown value", provider: { quantizations: ["fp5"] }, message: "openRouter.provider.quantizations" },
  { name: "quantizations upper case", provider: { quantizations: ["FP8"] }, message: "openRouter.provider.quantizations" },
  { name: "quantizations non-string entry", provider: { quantizations: [8] }, message: "openRouter.provider.quantizations" },
  { name: "quantizations sparse", provider: { quantizations: Array(1) }, message: "openRouter.provider.quantizations" },
  { name: "quantizations scalar", provider: { quantizations: "fp8" }, message: "openRouter.provider.quantizations" },
  { name: "quantizations null", provider: { quantizations: null }, message: "openRouter.provider.quantizations" },
  { name: "enforceDistillableText string", provider: { enforceDistillableText: "true" }, message: "openRouter.provider.enforceDistillableText" },
  { name: "enforceDistillableText number", provider: { enforceDistillableText: 1 }, message: "openRouter.provider.enforceDistillableText" },
  { name: "enforceDistillableText null", provider: { enforceDistillableText: null }, message: "openRouter.provider.enforceDistillableText" },
  { name: "sort object without by", provider: { sort: {} }, message: "openRouter.provider.sort.by" },
  { name: "sort object unknown by", provider: { sort: { by: "quality" } }, message: "openRouter.provider.sort.by" },
  { name: "sort object non-string by", provider: { sort: { by: 1 } }, message: "openRouter.provider.sort.by" },
  { name: "sort object unknown partition", provider: { sort: { by: "price", partition: "all" } }, message: "openRouter.provider.sort.partition" },
  { name: "sort object null partition", provider: { sort: { by: "price", partition: null } }, message: "openRouter.provider.sort.partition" },
  { name: "sort object unsupported field", provider: { sort: { by: "price", direction: "asc" } }, message: "openRouter.provider.sort contains an unsupported field" }
];
for (const field of ["preferredMinThroughput", "preferredMaxLatency"]) {
  const path = `openRouter.provider.${field}`;
  for (const [shape, value, message] of [
    ["zero", 0, path],
    ["negative", -1, path],
    ["NaN", NaN, path],
    ["infinite", Infinity, path],
    ["string", "10", path],
    ["null", null, path],
    ["boolean", true, path],
    ["array", [], path],
    ["empty percentile object", {}, path],
    ["unsupported percentile", { p95: 1 }, `${path} contains an unsupported field`],
    ["zero p50", { p50: 0 }, `${path}.p50`],
    ["negative p75", { p75: -1 }, `${path}.p75`],
    ["NaN p90", { p90: NaN }, `${path}.p90`],
    ["string p99", { p99: "1" }, `${path}.p99`]
  ] as const) {
    invalid.push({ name: `${field} ${shape}`, provider: { [field]: value }, message });
  }
}

describe("OpenRouter provider-selection fields", () => {
  it("sends every documented quantization as provider.quantizations", async () => {
    expect(await sentProvider({ quantizations })).toEqual({ quantizations });
  });

  it("sends a subset of quantizations in the caller's order", async () => {
    expect(await sentProvider({ quantizations: ["fp8", "bf16"] })).toEqual({ quantizations: ["fp8", "bf16"] });
  });

  it.each(["preferredMinThroughput", "preferredMaxLatency"] as const)("sends %s as a number in snake_case", async (field) => {
    const wire = field === "preferredMinThroughput" ? "preferred_min_throughput" : "preferred_max_latency";
    expect(await sentProvider({ [field]: 2.5 })).toEqual({ [wire]: 2.5 });
  });

  it.each(["preferredMinThroughput", "preferredMaxLatency"] as const)("sends %s percentile cutoffs in snake_case", async (field) => {
    const wire = field === "preferredMinThroughput" ? "preferred_min_throughput" : "preferred_max_latency";
    const cutoffs = { p50: 1, p75: 2, p90: 3, p99: 5 };
    expect(await sentProvider({ [field]: cutoffs })).toEqual({ [wire]: cutoffs });
    expect(await sentProvider({ [field]: { p90: 50 } })).toEqual({ [wire]: { p90: 50 } });
  });

  it.each([true, false])("sends enforceDistillableText %s as enforce_distillable_text", async (value) => {
    expect(await sentProvider({ enforceDistillableText: value })).toEqual({ enforce_distillable_text: value });
  });

  it.each(["price", "throughput", "latency"])("sends the sort object form with by %s", async (by) => {
    expect(await sentProvider({ sort: { by } })).toEqual({ sort: { by } });
  });

  it.each(["model", "none"])("sends the sort object form with partition %s", async (partition) => {
    expect(await sentProvider({ sort: { by: "throughput", partition } })).toEqual({ sort: { by: "throughput", partition } });
  });

  it("sends the new fields alongside the existing ones", async () => {
    const provider = {
      order: ["Google"],
      allowFallbacks: false,
      sort: { by: "latency", partition: "none" },
      quantizations: ["fp8"],
      preferredMinThroughput: { p90: 50 },
      preferredMaxLatency: 3,
      enforceDistillableText: true,
      dataCollection: "deny",
      zdr: true
    };
    expect(await sentProvider(provider)).toEqual({
      order: ["Google"],
      allow_fallbacks: false,
      sort: { by: "latency", partition: "none" },
      quantizations: ["fp8"],
      preferred_min_throughput: { p90: 50 },
      preferred_max_latency: 3,
      enforce_distillable_text: true,
      data_collection: "deny",
      zdr: true
    });
  });

  it.each(invalid)("throws a TypeError for $name", ({ provider, message }) => {
    expect(() => openRouterBody(baseUrl, { provider })).toThrow(TypeError);
    expect(() => openRouterBody(baseUrl, { provider })).toThrow(message);
  });

  it.each(invalid)("sends no request for $name", async ({ provider, message }) => {
    const r = recorder();
    await expect(factory(r.fetch, { provider }).generate(request)).rejects.toThrow(message);
    expect(r.bodies).toHaveLength(0);
  });

  it("revalidates caller-mutated quantizations before a later request", async () => {
    const r = recorder();
    const options = { provider: { quantizations: ["fp8"] } };
    const provider = factory(r.fetch, options);
    await provider.generate(request);
    options.provider.quantizations = ["fp5"];
    await expect(provider.generate(request)).rejects.toThrow("openRouter.provider.quantizations");
    expect(r.bodies).toHaveLength(1);
  });

  it("CONTROL: existing provider fields serialize as before", async () => {
    const provider = {
      order: ["Google", "Amazon Bedrock"],
      allowFallbacks: false,
      sort: "latency",
      only: ["Google"],
      ignore: ["Azure"],
      maxPrice: { prompt: 0, completion: 2.5, request: 0.01, image: 0.02 },
      requireParameters: true,
      dataCollection: "deny",
      zdr: true
    };
    expect(await sentProvider(provider)).toEqual({
      order: ["Google", "Amazon Bedrock"],
      allow_fallbacks: false,
      sort: "latency",
      only: ["Google"],
      ignore: ["Azure"],
      max_price: { prompt: 0, completion: 2.5, request: 0.01, image: 0.02 },
      require_parameters: true,
      data_collection: "deny",
      zdr: true
    });
  });

  it("CONTROL: the string sort form keeps its existing error", () => {
    expect(() => openRouterBody(baseUrl, { provider: { sort: "quality" } })).toThrow("openRouter.provider.sort must be price or throughput or latency.");
  });

  it("CONTROL: inherited values of the new fields are never sent", async () => {
    const inherited = Object.create({ quantizations: ["fp8"], preferredMaxLatency: 1, enforceDistillableText: true }) as Record<string, unknown>;
    inherited.order = ["Google"];
    expect(await sentProvider(inherited)).toEqual({ order: ["Google"] });
  });

  it("CONTROL: an inherited string sort is still sent, as before", async () => {
    const inherited = Object.create({ sort: "price" }) as Record<string, unknown>;
    expect(await sentProvider(inherited)).toEqual({ sort: "price" });
  });

  it("CONTROL: other endpoints ignore the new fields, even when malformed", () => {
    expect(openRouterBody("https://compatible.example/v1", { provider: { quantizations: ["fp5"], sort: { by: "quality" } } })).toEqual({});
  });
});
