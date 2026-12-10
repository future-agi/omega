import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

// OpenRouter request options whose bill is not the configured model's token price, so a hard spend budget refuses them
// before any request:
// - serviceTier "priority": "Priority processing; higher price." (https://openrouter.ai/docs/guides/features/service-tiers)
// - the file-parser plugin's "mistral-ocr" PDF engine: "$2 per 1,000 pages", on top of tokens
//   (https://openrouter.ai/docs/guides/overview/multimodal/pdfs)
// - the model "openrouter/auto": "each request is billed at the price of the model it is routed to"
//   (https://openrouter.ai/openrouter/auto), as with openRouter.autoRouter.
// "default" and "flex" tiers, the "cloudflare-ai" (free) and "native" (input tokens) PDF engines and Predicted Outputs
// (rejected tokens are billed as completion tokens) stay priced by tokens and proceed.
const baseUrl = "https://openrouter.ai/api/v1";

function requestFor(model: string): ModelRequest {
  return {
    agent: { id: "open-router-hard-budget-fees-test", name: "OpenRouter hard budget fees test", instructions: "Reply briefly.", model },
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

function direct(fetch: typeof globalThis.fetch, model: string, openRouter?: unknown) {
  const options = { id: "openrouter-direct", baseUrl, model, apiKey: "fixture", fetch, ...(openRouter !== undefined ? { openRouter } : {}) };
  return chatCompletionsModel(options as unknown as Parameters<typeof chatCompletionsModel>[0]) as models.ChatCompletionsCompatibleProvider;
}

function run(provider: models.ModelProvider, mode: "block" | "warn") {
  return runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, "Hello", {
    providers: [provider], autoTracing: false,
    spendBudget: { mode, maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
  });
}

const refused: Array<{ name: string; model: string; openRouter?: unknown; message: RegExp }> = [
  { name: "openRouter.serviceTier \"priority\"", model: "openai/gpt-4o", openRouter: { serviceTier: "priority" }, message: /Hard budgets cannot price OpenRouter's priority service tier/ },
  {
    name: "the file-parser plugin's mistral-ocr engine",
    model: "openai/gpt-4o",
    openRouter: { plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }] },
    message: /Hard budgets cannot price OpenRouter's mistral-ocr PDF engine/
  },
  { name: "the model openrouter/auto", model: "openrouter/auto", message: /Auto Router/ }
];

describe("OpenRouter fee-bearing options under a hard spend budget", () => {
  it.each(refused)("the hard input estimator refuses $name", ({ model, openRouter, message }) => {
    const r = recorder();
    const provider = direct(r.fetch, model, openRouter);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toThrow(message);
    expect(r.bodies).toHaveLength(0);
  });

  it.each(refused)("a block-mode hard budget refuses $name before any fetch", async ({ model, openRouter, message }) => {
    const r = recorder();
    await expect(run(direct(r.fetch, model, openRouter), "block")).rejects.toThrow(message);
    expect(r.bodies).toHaveLength(0);
  });

  it.each(refused)("CONTROL: $name under a warn-mode budget sends", async ({ model, openRouter }) => {
    const r = recorder();
    await run(direct(r.fetch, model, openRouter), "warn");
    expect(r.bodies).toHaveLength(1);
  });

  const priced: Array<{ name: string; openRouter: unknown; sent: (body: JsonObject) => unknown; expected: unknown }> = [
    { name: "serviceTier \"default\"", openRouter: { serviceTier: "default" }, sent: (body) => body.service_tier, expected: "default" },
    { name: "serviceTier \"flex\"", openRouter: { serviceTier: "flex" }, sent: (body) => body.service_tier, expected: "flex" },
    {
      name: "the file-parser plugin's cloudflare-ai engine",
      openRouter: { plugins: [{ id: "file-parser", pdf: { engine: "cloudflare-ai" } }] },
      sent: (body) => body.plugins,
      expected: [{ id: "file-parser", pdf: { engine: "cloudflare-ai" } }]
    },
    {
      name: "the file-parser plugin's native engine",
      openRouter: { plugins: [{ id: "file-parser", pdf: { engine: "native" } }] },
      sent: (body) => body.plugins,
      expected: [{ id: "file-parser", pdf: { engine: "native" } }]
    },
    {
      name: "a predicted output",
      openRouter: { prediction: { type: "content", content: "Hello" } },
      sent: (body) => body.prediction,
      expected: { type: "content", content: "Hello" }
    }
  ];

  it.each(priced)("CONTROL: $name proceeds under a hard budget", async ({ openRouter, sent, expected }) => {
    const r = recorder();
    await run(direct(r.fetch, "openai/gpt-4o", openRouter), "block");
    expect(r.bodies).toHaveLength(1);
    expect(sent(r.bodies[0]!)).toEqual(expected);
  });
});
