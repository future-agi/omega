import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

// Chat Completions `web_search_options` (https://developers.openai.com/api/docs/guides/tools-web-search) adds a
// per-search fee that no price table holds, so a hard spend budget refuses it before any request, as it refuses
// OpenRouter's :online variant. A soft budget (mode "warn") and no budget send the field.
const REFUSAL = /Hard budgets cannot price the Chat Completions web_search_options fee/;

function requestFor(model: string): ModelRequest {
  return {
    agent: { id: "web-search-hard-budget-test", name: "Web search hard budget test", instructions: "Reply briefly.", model },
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

function chat(fetch: typeof globalThis.fetch, extra: Record<string, unknown> = {}, model = "gpt-4o-search-preview", baseUrl = "https://api.openai.com/v1") {
  const options = { id: "cc-search", baseUrl, model, apiKey: "fixture", fetch, ...extra };
  return chatCompletionsModel(options as unknown as Parameters<typeof chatCompletionsModel>[0]) as models.ChatCompletionsCompatibleProvider;
}

function hardRun(provider: models.ModelProvider) {
  return runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, "Hello", {
    providers: [provider], autoTracing: false,
    spendBudget: { mode: "block", maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
  });
}

describe("Chat Completions webSearchOptions under a hard spend budget", () => {
  const refused: Array<{ name: string; webSearchOptions: unknown }> = [
    { name: "webSearchOptions: true", webSearchOptions: true },
    { name: "webSearchOptions: { searchContextSize: \"low\" }", webSearchOptions: { searchContextSize: "low" } },
    { name: "webSearchOptions with a userLocation", webSearchOptions: { userLocation: { country: "GB" } } }
  ];

  // On gpt-4o-mini, so the field is refused on its own: a search model is refused by its id first (see
  // always-searching-hard-budget.test.ts).
  it.each(refused)("the hard input estimator refuses $name", ({ webSearchOptions }) => {
    const r = recorder();
    const provider = chat(r.fetch, { webSearchOptions }, "gpt-4o-mini");
    expect(() => provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toThrow(REFUSAL);
    expect(r.bodies).toHaveLength(0);
  });

  it.each(refused)("a block-mode hard budget refuses $name before any fetch", async ({ webSearchOptions }) => {
    const r = recorder();
    const provider = chat(r.fetch, { webSearchOptions }, "gpt-4o-mini");
    await expect(hardRun(provider)).rejects.toThrow(REFUSAL);
    expect(r.bodies).toHaveLength(0);
  });

  it("a block-mode hard budget refuses webSearchOptions on a compatible endpoint other than OpenAI", async () => {
    const r = recorder();
    const provider = chat(r.fetch, { webSearchOptions: true }, "search-model", "https://compatible.example/v1");
    await expect(hardRun(provider)).rejects.toThrow(REFUSAL);
    expect(r.bodies).toHaveLength(0);
  });

  // A model that is not a search model: OpenAI's search models search on every request, field or not, which this
  // change does not rule on (see isAlwaysSearchingModel in denied-tool-unavailable.ts).
  it("CONTROL: a hard budget without webSearchOptions proceeds", async () => {
    const r = recorder();
    const provider = chat(r.fetch, {}, "gpt-4o-mini");
    await hardRun(provider);
    expect(r.bodies).toHaveLength(1);
    expect(Object.hasOwn(r.bodies[0]!, "web_search_options")).toBe(false);
  });

  it("CONTROL: a hard budget with webSearchOptions: false proceeds and sends no web_search_options", async () => {
    const r = recorder();
    const provider = chat(r.fetch, { webSearchOptions: false }, "gpt-4o-mini");
    await hardRun(provider);
    expect(r.bodies).toHaveLength(1);
    expect(Object.hasOwn(r.bodies[0]!, "web_search_options")).toBe(false);
  });

  it("CONTROL: webSearchOptions without a budget sends web_search_options", async () => {
    const r = recorder();
    const provider = chat(r.fetch, { webSearchOptions: { searchContextSize: "low" } });
    await runAgent({ name: "Unbudgeted", instructions: "Reply briefly.", model: provider.id }, "Hello", { providers: [provider], autoTracing: false });
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]!.web_search_options).toEqual({ search_context_size: "low" });
  });

  it("CONTROL: webSearchOptions under a soft (warn-mode) budget sends web_search_options", async () => {
    const r = recorder();
    const provider = chat(r.fetch, { webSearchOptions: true });
    await runAgent({ name: "Soft", instructions: "Reply briefly.", model: provider.id }, "Hello", {
      providers: [provider], autoTracing: false,
      spendBudget: { mode: "warn", maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
    });
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]!.web_search_options).toEqual({});
  });

  it("CONTROL: a hard budget refuses an OpenRouter :online model before any fetch", async () => {
    const r = recorder();
    const provider = chat(r.fetch, {}, "openai/gpt-5.2:online", "https://openrouter.ai/api/v1");
    await expect(hardRun(provider)).rejects.toThrow(/:online web-search fee/);
    expect(r.bodies).toHaveLength(0);
  });
});
