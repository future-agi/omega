import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import type { ContentPart, JsonObject, ModelRequest } from "./types.js";

// A PDF file part sent to OpenRouter with no file-parser engine is parsed with mistral-ocr when the model has no native
// file input: "If you don't explicitly specify an engine, OpenRouter will default first to the model's native file
// processing capabilities, and if that's not available, we will use the mistral-ocr engine."
// (https://openrouter.ai/docs/guides/overview/multimodal/pdfs). mistral-ocr is billed per page, which no price table
// holds, so a hard spend budget refuses the request before any fetch. The cloudflare-ai (free) and native (input
// tokens) engines are priced and proceed; a soft budget (mode "warn") sends the request as is.
const OPENROUTER = "https://openrouter.ai/api/v1";
const REFUSAL = /Hard budgets cannot price a PDF sent to OpenRouter with no file-parser engine, which falls back to mistral-ocr, billed per page; pick the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
const PDF: ContentPart = { type: "file", data: "JVBERi0xLjQK", mimeType: "application/pdf", filename: "invoice.pdf" };
const INPUT: ContentPart[] = [{ type: "text", text: "Summarise the invoice." }, PDF];

function requestFor(model: string, content: string | ContentPart[] = INPUT): ModelRequest {
  return {
    agent: { id: "open-router-pdf-fallback-test", name: "OpenRouter PDF fallback test", instructions: "Reply briefly.", model },
    messages: [{ role: "user", content }],
    tools: [],
    modalities: ["text", "file"]
  } as ModelRequest;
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

function openRouter(fetch: typeof globalThis.fetch, routing?: unknown, baseUrl = OPENROUTER) {
  const options = { id: "openrouter-pdf", baseUrl, model: "meta-llama/llama-3.3-70b-instruct", apiKey: "fixture", fetch, pdfAsFilePart: true, ...(routing !== undefined ? { openRouter: routing } : {}) };
  return chatCompletionsModel(options as unknown as Parameters<typeof chatCompletionsModel>[0]) as models.ChatCompletionsCompatibleProvider;
}

function run(provider: models.ModelProvider, mode: "block" | "warn") {
  return runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, INPUT, {
    providers: [provider], autoTracing: false,
    spendBudget: { mode, maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
  });
}

const fileParts = (body: JsonObject) => JSON.stringify(body.messages).includes("\"type\":\"file\"");

const unpriced: Array<{ name: string; routing?: unknown; baseUrl?: string }> = [
  { name: "no openRouter option" },
  { name: "a plugin list without file-parser", routing: { plugins: [{ id: "response-healing" }] } },
  { name: "a file-parser plugin with no engine", routing: { plugins: [{ id: "file-parser" }] } },
  { name: "a disabled file-parser plugin naming cloudflare-ai", routing: { plugins: [{ id: "file-parser", enabled: false, pdf: { engine: "cloudflare-ai" } }] } },
  { name: "the OpenRouter host written with a trailing dot", baseUrl: "https://openrouter.ai./api/v1" },
  { name: "the OpenRouter host in upper case", baseUrl: "https://OpenRouter.AI/api/v1" }
];

describe("a PDF to OpenRouter with no file-parser engine under a hard spend budget", () => {
  it.each(unpriced)("the hard input estimator refuses $name before any fetch", ({ routing, baseUrl }) => {
    const r = recorder();
    const provider = openRouter(r.fetch, routing, baseUrl);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toThrow(REFUSAL);
    expect(r.bodies).toHaveLength(0);
  });

  it("a block-mode hard budget refuses the run before any fetch", async () => {
    const r = recorder();
    await expect(run(openRouter(r.fetch), "block")).rejects.toThrow(REFUSAL);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: a warn-mode budget sends the PDF as a file part with no engine", async () => {
    const r = recorder();
    await run(openRouter(r.fetch), "warn");
    expect(r.bodies).toHaveLength(1);
    expect(fileParts(r.bodies[0]!)).toBe(true);
    expect(r.bodies[0]!.plugins).toBeUndefined();
  });

  it("CONTROL: with no budget the PDF is sent as a file part with no engine", async () => {
    const r = recorder();
    await openRouter(r.fetch).generate(requestFor("meta-llama/llama-3.3-70b-instruct"));
    expect(r.bodies).toHaveLength(1);
    expect(fileParts(r.bodies[0]!)).toBe(true);
    expect(r.bodies[0]!.plugins).toBeUndefined();
  });

  it.each([
    { name: "cloudflare-ai", engine: "cloudflare-ai" },
    { name: "native", engine: "native" }
  ])("CONTROL: an explicit $name engine proceeds under a hard budget and is sent", async ({ engine }) => {
    const r = recorder();
    await run(openRouter(r.fetch, { plugins: [{ id: "file-parser", pdf: { engine } }] }), "block");
    expect(r.bodies).toHaveLength(1);
    expect(fileParts(r.bodies[0]!)).toBe(true);
    expect(r.bodies[0]!.plugins).toEqual([{ id: "file-parser", pdf: { engine } }]);
  });

  it("CONTROL: an explicit mistral-ocr engine is refused as before", () => {
    const r = recorder();
    const provider = openRouter(r.fetch, { plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }] });
    expect(() => provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toThrow(/Hard budgets cannot price OpenRouter's mistral-ocr PDF engine/);
  });

  it("CONTROL: a text-only request to OpenRouter with no engine proceeds under a hard budget", () => {
    const r = recorder();
    const provider = openRouter(r.fetch);
    expect(provider.hardBudget.estimateInputTokens(requestFor(provider.id, "Hello"))).toBeGreaterThan(0);
  });

  it("CONTROL: a PDF file part to another host proceeds under a hard budget", () => {
    const r = recorder();
    const provider = openRouter(r.fetch, undefined, "https://compatible.example/v1");
    expect(provider.hardBudget.estimateInputTokens(requestFor(provider.id))).toBeGreaterThan(0);
  });
});
