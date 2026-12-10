import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import type { ContentPart, JsonObject, ModelRequest } from "./types.js";

// Under a hard budget, a PDF to OpenRouter on the Chat Completions route proceeds only when openRouter.plugins holds exactly
// one file-parser entry, that entry is not disabled, and it names the cloudflare-ai or native engine. OpenRouter does not
// document how it merges duplicate plugin ids, so a disabled or engine-less duplicate could win and leave mistral-ocr open;
// any second file-parser entry is refused before any fetch. Local stub fetch only.
const OPENROUTER = "https://openrouter.ai/api/v1";
const MODEL = "meta-llama/llama-3.3-70b-instruct";
const NO_ENGINE = /Hard budgets cannot price a PDF sent to OpenRouter with no file-parser engine, which falls back to mistral-ocr, billed per page; pick the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
const DUPLICATE = /OpenRouter does not document how it merges more than one file-parser entry, so send exactly one\./;
const NO_ENGINE_ROUTE = /Hard budgets cannot price a PDF sent to OpenRouter by this provider \(.+\), which sends no file-parser engine, so OpenRouter can fall back to mistral-ocr, billed per page; send the PDF with chatCompletionsModel and the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
// A one-page PDF whose page count the Anthropic bound reads, so a control on another host proceeds.
const ONE_PAGE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
  "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1").toString("base64");
const PDF: ContentPart = { type: "file", data: ONE_PAGE_PDF, mimeType: "application/pdf", filename: "invoice.pdf" };
const PDF_URL: ContentPart = { type: "file", url: "https://files.example/invoice.pdf", mimeType: "application/pdf", filename: "invoice.pdf" };
const INPUT: ContentPart[] = [{ type: "text", text: "Summarise the invoice." }, PDF];

function requestFor(content: string | ContentPart[] = INPUT): ModelRequest {
  return {
    agent: { id: "open-router-pdf-duplicate-parser-test", name: "OpenRouter PDF duplicate parser test", instructions: "Reply briefly.", model: MODEL },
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

function chat(fetch: typeof globalThis.fetch, extra: Record<string, unknown> = {}) {
  const options = { id: "openrouter-pdf", baseUrl: OPENROUTER, model: MODEL, apiKey: "fixture", fetch, pdfAsFilePart: true, ...extra };
  return chatCompletionsModel(options as unknown as Parameters<typeof chatCompletionsModel>[0]) as models.ChatCompletionsCompatibleProvider;
}

function run(provider: models.ModelProvider, mode: "block" | "warn") {
  return runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, INPUT, {
    providers: [provider], autoTracing: false,
    spendBudget: { mode, maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
  });
}

const fileParser = (engine?: string, enabled?: boolean) => ({
  id: "file-parser", ...(enabled === undefined ? {} : { enabled }), ...(engine === undefined ? {} : { pdf: { engine } })
});

describe("more than one file-parser entry under a hard budget", () => {
  it.each([
    { name: "a native entry beside a disabled entry with no engine", plugins: [fileParser("native"), fileParser(undefined, false)] },
    { name: "a native entry beside a cloudflare-ai entry", plugins: [fileParser("native"), fileParser("cloudflare-ai")] },
    { name: "two native entries", plugins: [fileParser("native"), fileParser("native")] },
    { name: "a cloudflare-ai entry beside a disabled native entry", plugins: [fileParser("cloudflare-ai"), fileParser("native", false)] },
    { name: "a disabled native entry beside a native entry", plugins: [fileParser("native", false), fileParser("native")] }
  ])("the hard input estimator refuses a PDF with $name, naming the duplicate entries, before any fetch", ({ plugins }) => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins } });
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(NO_ENGINE);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(DUPLICATE);
    expect(r.bodies).toHaveLength(0);
  });

  it("a block-mode hard budget refuses a run whose PDF goes with a native entry beside a disabled entry, before any fetch", async () => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins: [fileParser("native"), fileParser(undefined, false)] } });
    await expect(run(provider, "block")).rejects.toThrow(NO_ENGINE);
    await expect(run(provider, "block")).rejects.toThrow(DUPLICATE);
    expect(r.bodies).toHaveLength(0);
  });

  it.each([
    { name: "a single native entry", plugins: [fileParser("native")] },
    { name: "a single cloudflare-ai entry", plugins: [fileParser("cloudflare-ai")] },
    { name: "a single native entry marked enabled", plugins: [fileParser("native", true)] }
  ])("CONTROL: a PDF with $name proceeds under a hard budget", ({ plugins }) => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins } });
    expect(provider.hardBudget.estimateInputTokens(requestFor())).toBeGreaterThan(0);
  });

  it.each([
    { name: "a single disabled native entry", plugins: [fileParser("native", false)] },
    { name: "a single entry with no engine", plugins: [fileParser()] }
  ])("CONTROL: a PDF with $name is refused for no engine without the duplicate sentence", ({ plugins }) => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins } });
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(NO_ENGINE);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).not.toThrow(DUPLICATE);
    expect(r.bodies).toHaveLength(0);
  });

  it.each([
    { name: "a native entry beside a disabled entry with no engine", plugins: [fileParser("native"), fileParser(undefined, false)] },
    { name: "two native entries", plugins: [fileParser("native"), fileParser("native")] },
    { name: "a native entry beside a file-parser entry with no engine", plugins: [fileParser("native"), fileParser()] }
  ])("CONTROL: text-only input with $name proceeds under a hard budget", ({ plugins }) => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins } });
    expect(provider.hardBudget.estimateInputTokens(requestFor("Hello"))).toBeGreaterThan(0);
  });
});
