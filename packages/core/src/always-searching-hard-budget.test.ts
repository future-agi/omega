import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

// A model that searches the web on every request charges a per-search fee whether or not the request sets a field:
// OpenAI's Chat Completions search models (https://developers.openai.com/api/docs/guides/tools-web-search) and
// Perplexity's API. No price table holds that fee, so a hard
// spend budget refuses such a model before any request, by the ids and the host isAlwaysSearchingModel and
// assertSearchDenyHolds already match (denied-tool-unavailable.ts). isAlwaysSearchingModel drops a `vendor/` prefix and
// a `:variant` suffix, so the OpenRouter ids `perplexity/sonar` and `openai/gpt-4o-search-preview` match too.
// A soft budget (mode "warn") and no budget send the request.
const refusal = (model: string) =>
  new RegExp(`This model \\(${model.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\) charges a per-search fee that hard budgets can't count yet; use a soft budget or a priced model\\.`);

function requestFor(model: string): ModelRequest {
  return {
    agent: { id: "always-searching-hard-budget-test", name: "Always-searching hard budget test", instructions: "Reply briefly.", model },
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

function chat(fetch: typeof globalThis.fetch, model: string, baseUrl: string, extra: Record<string, unknown> = {}) {
  const options = { id: "cc-search", baseUrl, model, apiKey: "fixture", fetch, ...extra };
  return chatCompletionsModel(options as unknown as Parameters<typeof chatCompletionsModel>[0]) as models.ChatCompletionsCompatibleProvider;
}

function responses(fetch: typeof globalThis.fetch, model: string, baseUrl: string) {
  return new models.StructuredResponsesProvider({ id: "responses-search", model, baseUrl, apiKey: "fixture", fetch } as never);
}

function run(provider: models.ModelProvider, mode?: "block" | "warn") {
  return runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, "Hello", {
    providers: [provider], autoTracing: false,
    ...(mode !== undefined
      ? { spendBudget: { mode, maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } }
      : {})
  });
}

const OPENAI = "https://api.openai.com/v1";
const PERPLEXITY = "https://api.perplexity.ai";
const OPENROUTER = "https://openrouter.ai/api/v1";

const refused: Array<{ name: string; model: string; baseUrl: string }> = [
  { name: "gpt-4o-search-preview on OpenAI", model: "gpt-4o-search-preview", baseUrl: OPENAI },
  { name: "gpt-4o-mini-search-preview on OpenAI", model: "gpt-4o-mini-search-preview", baseUrl: OPENAI },
  { name: "gpt-5-search-api on OpenAI", model: "gpt-5-search-api", baseUrl: OPENAI },
  { name: "a dated search model id on OpenAI", model: "gpt-4o-search-preview-2025-03-11", baseUrl: OPENAI },
  { name: "Perplexity sonar on the Perplexity API", model: "sonar", baseUrl: PERPLEXITY },
  { name: "Perplexity sonar-pro on the Perplexity API", model: "sonar-pro", baseUrl: PERPLEXITY },
  { name: "a model on the Perplexity API that is not named sonar", model: "r1-1776", baseUrl: PERPLEXITY },
  { name: "perplexity/sonar through OpenRouter", model: "perplexity/sonar", baseUrl: OPENROUTER },
  { name: "openai/gpt-4o-search-preview through OpenRouter", model: "openai/gpt-4o-search-preview", baseUrl: OPENROUTER },
  { name: "sonar on another compatible endpoint", model: "sonar", baseUrl: "https://compatible.example/v1" }
];

describe("Chat Completions always-searching models under a hard spend budget", () => {
  it.each(refused)("the hard input estimator refuses $name", ({ model, baseUrl }) => {
    const r = recorder();
    const provider = chat(r.fetch, model, baseUrl);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toThrow(refusal(model));
    expect(r.bodies).toHaveLength(0);
  });

  it.each(refused)("a block-mode hard budget refuses $name before any fetch", async ({ model, baseUrl }) => {
    const r = recorder();
    const provider = chat(r.fetch, model, baseUrl);
    await expect(run(provider, "block")).rejects.toThrow(refusal(model));
    expect(r.bodies).toHaveLength(0);
  });

  it("a search model with webSearchOptions is refused for the model, not the field", async () => {
    const r = recorder();
    const provider = chat(r.fetch, "gpt-4o-search-preview", OPENAI, { webSearchOptions: true });
    await expect(run(provider, "block")).rejects.toThrow(refusal("gpt-4o-search-preview"));
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: gpt-4o-mini under a hard budget proceeds", async () => {
    const r = recorder();
    await run(chat(r.fetch, "gpt-4o-mini", OPENAI), "block");
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]?.model).toBe("gpt-4o-mini");
  });

  it("CONTROL: a model whose name only contains search proceeds under a hard budget", async () => {
    const r = recorder();
    await run(chat(r.fetch, "acme/search-reranker", "https://compatible.example/v1"), "block");
    expect(r.bodies).toHaveLength(1);
  });

  it.each(refused)("CONTROL: $name with no budget sends", async ({ model, baseUrl }) => {
    const r = recorder();
    await run(chat(r.fetch, model, baseUrl));
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]?.model).toBe(model);
  });

  it.each(refused)("CONTROL: $name under a warn-mode budget sends", async ({ model, baseUrl }) => {
    const r = recorder();
    await run(chat(r.fetch, model, baseUrl), "warn");
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]?.model).toBe(model);
  });
});

describe("Responses always-searching models under a hard spend budget", () => {
  const responsesRefused: Array<{ name: string; model: string; baseUrl: string }> = [
    { name: "gpt-5-search-api on OpenAI", model: "gpt-5-search-api", baseUrl: OPENAI },
    { name: "sonar on the Perplexity API", model: "sonar", baseUrl: PERPLEXITY },
    { name: "a model on the Perplexity API that is not named sonar", model: "openai/gpt-5.2", baseUrl: PERPLEXITY }
  ];

  it.each(responsesRefused)("the hard input estimator refuses $name", ({ model, baseUrl }) => {
    const calls: unknown[] = [];
    const provider = responses(async (...args) => { calls.push(args); throw new Error("no request expected"); }, model, baseUrl);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toThrow(refusal(model));
    expect(calls).toHaveLength(0);
  });

  it.each(responsesRefused)("a block-mode hard budget refuses $name before any fetch", async ({ model, baseUrl }) => {
    const calls: unknown[] = [];
    const provider = responses(async (...args) => { calls.push(args); throw new Error("no request expected"); }, model, baseUrl);
    await expect(run(provider, "block")).rejects.toThrow(refusal(model));
    expect(calls).toHaveLength(0);
  });

  it("CONTROL: the hard input estimator prices gpt-4o-mini on OpenAI", () => {
    const provider = responses(async () => { throw new Error("no request expected"); }, "gpt-4o-mini", OPENAI);
    expect(provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toBeGreaterThan(0);
  });
});
