import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

// `api.perplexity.ai.` (one trailing dot, the fully qualified form) names the same DNS host as `api.perplexity.ai`, whose
// every model searches the web. The host match drops one trailing dot, so a hard spend budget and a web_search deny refuse
// it before any fetch, as they refuse `api.perplexity.ai`. A soft budget sends; another host with a trailing dot proceeds.
const refusal = (model: string) =>
  new RegExp(`This model \\(${model.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\) charges a per-search fee that hard budgets can't count yet; use a soft budget or a priced model\\.`);
const REFUSED = { code: "OMEGA_DENIED_TOOL_UNAVAILABLE", tool: "web_search", reason: "provider_always_searches" };
const MODEL = "r1-1776";

function requestFor(deny?: readonly string[]): ModelRequest {
  return {
    agent: { id: "tester", name: "tester", instructions: "Reply briefly.", model: MODEL, ...(deny === undefined ? {} : { deniedTools: deny }) },
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    modalities: ["text"]
  } as unknown as ModelRequest;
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

function chat(fetch: typeof globalThis.fetch, baseUrl: string) {
  const options = { id: "cc-host", baseUrl, model: MODEL, apiKey: "fixture", fetch };
  return chatCompletionsModel(options as unknown as Parameters<typeof chatCompletionsModel>[0]) as models.ChatCompletionsCompatibleProvider;
}

function run(provider: models.ModelProvider, mode: "block" | "warn") {
  return runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, "Hello", {
    providers: [provider], autoTracing: false,
    spendBudget: { mode, maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
  });
}

const perplexity = [
  { name: "api.perplexity.ai. with a trailing dot", baseUrl: "https://api.perplexity.ai./v1" },
  { name: "API.Perplexity.AI. in upper case with a trailing dot", baseUrl: "https://API.Perplexity.AI./v1" },
  { name: "api.perplexity.ai (CONTROL: refused as before)", baseUrl: "https://api.perplexity.ai/v1" }
];

describe("the Perplexity API host written with a trailing dot", () => {
  it.each(perplexity)("a hard budget refuses $name before any fetch", async ({ baseUrl }) => {
    const r = recorder();
    const provider = chat(r.fetch, baseUrl);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(refusal(MODEL));
    await expect(run(provider, "block")).rejects.toThrow(refusal(MODEL));
    expect(r.bodies).toHaveLength(0);
  });

  it.each(perplexity)("a web_search deny refuses $name before any fetch", async ({ baseUrl }) => {
    const r = recorder();
    const provider = chat(r.fetch, baseUrl);
    await expect(provider.generate(requestFor(["web_search"]))).rejects.toMatchObject(REFUSED);
    await expect(provider.stream!(requestFor(["web_search"])).next()).rejects.toMatchObject(REFUSED);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: a warn-mode budget sends to api.perplexity.ai.", async () => {
    const r = recorder();
    await run(chat(r.fetch, "https://api.perplexity.ai./v1"), "warn");
    expect(r.bodies).toHaveLength(1);
  });

  it("CONTROL: another host with a trailing dot is not refused by a hard budget or a web_search deny", async () => {
    const r = recorder();
    const provider = chat(r.fetch, "https://compatible.example./v1");
    expect(provider.hardBudget.estimateInputTokens(requestFor())).toBeGreaterThan(0);
    await provider.generate(requestFor(["web_search"]));
    await run(provider, "block");
    expect(r.bodies).toHaveLength(2);
  });
});
