import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import { openRouterBody } from "./open-router-options.js";
import type { JsonObject, ModelRequest } from "./types.js";

// Presets: https://openrouter.ai/docs/guides/features/presets ("@preset/<slug>" as the model, a `preset` field
// that takes the same "@preset/<slug>" reference and ignores a bare slug, and "<model>@preset/<slug>"). Variants: https://openrouter.ai/docs/guides/routing/model-variants/overview.
const baseUrl = "https://openrouter.ai/api/v1";

function requestFor(model: string): ModelRequest {
  return {
    agent: { id: "presets-variants-test", name: "Presets and variants test", instructions: "Reply briefly.", model },
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    modalities: ["text"]
  };
}

function recorder() {
  const bodies: JsonObject[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    bodies.push(body);
    if (body.stream === true) {
      const chunk = {
        model: body.model,
        choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      model: body.model,
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }]
    }), { headers: { "content-type": "application/json" } });
  };
  return { bodies, fetch };
}

function prefixed(fetch: typeof globalThis.fetch, spec: string, openRouter?: unknown) {
  // The cast lets malformed JavaScript input reach runtime validation.
  const options = { fetch, apiKey: "fixture", env: {}, retry: false, oneKey: false, ...(openRouter !== undefined ? { openRouter } : {}) };
  return models.createProviderFromModel(spec, options as Parameters<typeof models.createProviderFromModel>[1]);
}

function direct(fetch: typeof globalThis.fetch, model: string, openRouter?: unknown, url = baseUrl) {
  const options = { id: "openrouter-direct", baseUrl: url, model, apiKey: "fixture", fetch, ...(openRouter !== undefined ? { openRouter } : {}) };
  return chatCompletionsModel(options as unknown as Parameters<typeof chatCompletionsModel>[0]);
}

async function sentBody(spec: string, openRouter?: unknown): Promise<JsonObject> {
  const r = recorder();
  await prefixed(r.fetch, spec, openRouter).generate(requestFor(spec));
  expect(r.bodies).toHaveLength(1);
  return r.bodies[0]!;
}

async function sentDirectBody(model: string, openRouter?: unknown, url = baseUrl): Promise<JsonObject> {
  const r = recorder();
  const provider = direct(r.fetch, model, openRouter, url);
  await provider.generate(requestFor(provider.id));
  expect(r.bodies).toHaveLength(1);
  return r.bodies[0]!;
}

const invalidPresets: Array<{ name: string; preset: unknown }> = [
  { name: "empty", preset: "" },
  { name: "whitespace", preset: "   " },
  { name: "padded", preset: " email-copywriter" },
  { name: "number", preset: 1 },
  { name: "null", preset: null },
  { name: "boolean", preset: true },
  { name: "object", preset: { slug: "email-copywriter" } },
  { name: "an empty slug after @preset/", preset: "@preset/" },
  { name: "a slash after @preset/", preset: "@preset/team/email-copywriter" },
  { name: "a space after @preset/", preset: "@preset/email copywriter" },
  { name: "a repeated @preset/ prefix", preset: "@preset/@preset/email-copywriter" },
  { name: "a slash", preset: "team/email-copywriter" },
  { name: "a space", preset: "email copywriter" },
  { name: "a colon", preset: "email-copywriter:nitro" },
  { name: "a dot segment", preset: "." },
  { name: "a double dot segment", preset: ".." }
];

// Catalog variants (:free, :batch, and the deprecated :thinking and :extended) and routing variants
// (:nitro, :floor, :exacto, :online), plus the two combined ids the overview page documents.
const variants = [
  "meta-llama/llama-3.2-3b-instruct:free",
  "openai/gpt-5.2:batch",
  "anthropic/claude-3.7-sonnet:thinking",
  "meta-llama/llama-3.1-8b-instruct:extended",
  "openai/gpt-5.2:nitro",
  "meta-llama/llama-3.3-70b-instruct:floor",
  "moonshotai/kimi-k2-0905:exacto",
  "openai/gpt-5.2:online",
  "poolside/laguna-s-2.1:free:nitro",
  "openai/gpt-5.2:nitro:exacto"
];

describe("OpenRouter presets", () => {
  // OpenRouter ignores a bare slug in the preset field, so a bare openRouter.preset is sent as @preset/<slug>.
  it("sends a bare openRouter.preset slug as the top-level preset field @preset/<slug>", async () => {
    const body = await sentBody("openrouter:openai/gpt-4", { preset: "email-copywriter" });
    expect(body.preset).toBe("@preset/email-copywriter");
    expect(body.model).toBe("openai/gpt-4");
  });

  it("sends an openRouter.preset already written @preset/<slug> unchanged", async () => {
    const body = await sentBody("openrouter:openai/gpt-4", { preset: "@preset/email-copywriter" });
    expect(body.preset).toBe("@preset/email-copywriter");
  });

  it("sends openRouter.preset from chatCompletionsModel on OpenRouter's base URL", async () => {
    const body = await sentDirectBody("openai/gpt-4", { preset: "email-copywriter" });
    expect(body.preset).toBe("@preset/email-copywriter");
  });

  it("sends openRouter.preset beside the provider fields", async () => {
    const body = await sentBody("openrouter:openai/gpt-4", { preset: "Email_Copywriter.v2~a", provider: { sort: "price" } });
    expect(body.preset).toBe("@preset/Email_Copywriter.v2~a");
    expect(body.provider).toEqual({ sort: "price" });
  });

  it.each(invalidPresets)("throws a TypeError naming openRouter.preset for $name", ({ preset }) => {
    expect(() => openRouterBody(baseUrl, { preset })).toThrow(TypeError);
    expect(() => openRouterBody(baseUrl, { preset })).toThrow("openRouter.preset");
  });

  it.each(invalidPresets)("sends no request for a preset with $name", async ({ preset }) => {
    const r = recorder();
    const spec = "openrouter:openai/gpt-4";
    await expect(prefixed(r.fetch, spec, { preset }).generate(requestFor(spec))).rejects.toThrow("openRouter.preset");
    expect(r.bodies).toHaveLength(0);
  });

  it("revalidates a caller-mutated preset before a later request", async () => {
    const r = recorder();
    const spec = "openrouter:openai/gpt-4";
    const options: { preset: string } = { preset: "email-copywriter" };
    const provider = prefixed(r.fetch, spec, options);
    await provider.generate(requestFor(spec));
    options.preset = "email copywriter";
    await expect(provider.generate(requestFor(spec))).rejects.toThrow("openRouter.preset");
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]?.preset).toBe("@preset/email-copywriter");
  });

  it("CONTROL: an inherited preset is never sent", async () => {
    const inherited = Object.create({ preset: "email-copywriter" }) as Record<string, unknown>;
    const body = await sentBody("openrouter:openai/gpt-4", inherited);
    expect(Object.hasOwn(body, "preset")).toBe(false);
  });

  it("CONTROL: other endpoints ignore openRouter.preset, even when malformed", async () => {
    expect(openRouterBody("https://compatible.example/v1", { preset: "email-copywriter" })).toEqual({});
    expect(openRouterBody("https://compatible.example/v1", { preset: "" })).toEqual({});
    const body = await sentDirectBody("openai/gpt-4", { preset: "email-copywriter" }, "https://compatible.example/v1");
    expect(Object.hasOwn(body, "preset")).toBe(false);
  });

  it("CONTROL: no preset field is sent when openRouter.preset is unset", async () => {
    const body = await sentBody("openrouter:openai/gpt-4", { provider: { sort: "price" } });
    expect(Object.hasOwn(body, "preset")).toBe(false);
  });

  it.each(["@preset/email-copywriter", "openai/gpt-4@preset/email-copywriter"])(
    "CONTROL: the openrouter: prefix sends the model %s unchanged",
    async (model) => {
      expect((await sentBody(`openrouter:${model}`)).model).toBe(model);
    }
  );

  it.each(["@preset/email-copywriter", "openai/gpt-4@preset/email-copywriter"])(
    "CONTROL: chatCompletionsModel sends the model %s unchanged",
    async (model) => {
      expect((await sentDirectBody(model)).model).toBe(model);
    }
  );
});

describe("OpenRouter model variants", () => {
  it.each(variants)("CONTROL: the openrouter: prefix sends %s unchanged, later colons included", async (model) => {
    const body = await sentBody(`openrouter:${model}`);
    expect(body.model).toBe(model);
  });

  it.each(variants)("CONTROL: chatCompletionsModel sends %s unchanged", async (model) => {
    expect((await sentDirectBody(model)).model).toBe(model);
  });

  it("CONTROL: the provider id keeps the full spec, and only the first colon is the vendor split", async () => {
    const r = recorder();
    const spec = "openrouter:openai/gpt-5.2:nitro:exacto";
    const provider = prefixed(r.fetch, spec);
    expect(provider.id).toBe(spec);
    await provider.generate(requestFor(spec));
    expect(r.bodies[0]?.model).toBe("openai/gpt-5.2:nitro:exacto");
  });
});

// A preset can choose the model and its fallbacks, and :online adds OpenRouter's web-search fee: no price table
// prices either, so a hard budget refuses them before any request.
describe("OpenRouter presets and :online under a hard spend budget", () => {
  const refused: Array<{ name: string; model: string; openRouter?: unknown; message: RegExp }> = [
    { name: "openRouter.preset", model: "openai/gpt-4", openRouter: { preset: "email-copywriter" }, message: /OpenRouter preset/ },
    { name: "an @preset/ model", model: "@preset/email-copywriter", message: /OpenRouter preset/ },
    { name: "a <model>@preset/ model", model: "openai/gpt-4@preset/email-copywriter", message: /OpenRouter preset/ },
    { name: "an :online model", model: "openai/gpt-5.2:online", message: /:online/ },
    { name: "an :online model with a later variant", model: "openai/gpt-5.2:online:nitro", message: /:online/ },
    { name: "openRouter.webSearch", model: "openai/gpt-4", openRouter: { webSearch: {} }, message: /web search/ },
    { name: "openRouter.webSearch with an engine", model: "openai/gpt-4", openRouter: { webSearch: { engine: "exa" } }, message: /web search/ }
  ];

  it.each(refused)("the hard input estimator refuses $name", ({ model, openRouter, message }) => {
    const r = recorder();
    const provider = direct(r.fetch, model, openRouter) as models.ChatCompletionsCompatibleProvider;
    expect(() => provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toThrow(message);
    expect(r.bodies).toHaveLength(0);
  });

  it.each(refused)("a block-mode hard budget refuses $name before any request", async ({ model, openRouter, message }) => {
    const r = recorder();
    const provider = prefixed(r.fetch, `openrouter:${model}`, openRouter);
    await expect(runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, "Hello", {
      providers: [provider], autoTracing: false,
      spendBudget: { mode: "block", maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
    })).rejects.toThrow(message);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: a plain model and a routing variant other than :online still run under a hard budget", async () => {
    for (const model of ["openai/gpt-4", "openai/gpt-5.2:nitro"]) {
      const r = recorder();
      const provider = prefixed(r.fetch, `openrouter:${model}`);
      await runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, "Hello", {
        providers: [provider], autoTracing: false,
        spendBudget: { mode: "block", maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
      });
      expect(r.bodies).toHaveLength(1);
      expect(r.bodies[0]?.model).toBe(model);
    }
  });
});
