import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import type { ContentPart, JsonObject, ModelRequest } from "./types.js";

// With no file-parser engine, OpenRouter parses a PDF with mistral-ocr (billed per page) when the model reads no files
// itself (https://openrouter.ai/docs/guides/overview/multimodal/pdfs). OpenRouter's API hosts are openrouter.ai and the
// in-region eu.openrouter.ai and us.openrouter.ai (https://openrouter.ai/docs/guides/features/in-region-routing). A hard spend budget refuses a PDF to OpenRouter
// before any fetch unless every enabled file-parser plugin names the cloudflare-ai or native engine. The route is
// OpenRouter when the base URL is on one of OpenRouter's API hosts, or by configuration (an `openrouter:` model id, or
// the `openRouter` option) when a proxy base URL sits in front of OpenRouter. Soft budgets and no budget send as is.
const OPENROUTER = "https://openrouter.ai/api/v1";
const MODEL = "meta-llama/llama-3.3-70b-instruct";
const NO_ENGINE = /Hard budgets cannot price a PDF sent to OpenRouter with no file-parser engine, which falls back to mistral-ocr, billed per page; pick the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
const NO_ENGINE_ROUTE = /Hard budgets cannot price a PDF sent to OpenRouter by this provider \(.+\), which sends no file-parser engine, so OpenRouter can fall back to mistral-ocr, billed per page; send the PDF with chatCompletionsModel and the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
// A one-page PDF whose page count the Anthropic bound reads, so a control on another host proceeds.
const ONE_PAGE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
  "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1").toString("base64");
const PDF: ContentPart = { type: "file", data: ONE_PAGE_PDF, mimeType: "application/pdf", filename: "invoice.pdf" };
const PDF_URL: ContentPart = { type: "file", url: "https://files.example/invoice.pdf", mimeType: "application/pdf", filename: "invoice.pdf" };
const INPUT: ContentPart[] = [{ type: "text", text: "Summarise the invoice." }, PDF];

function requestFor(content: string | ContentPart[] = INPUT): ModelRequest {
  return {
    agent: { id: "open-router-pdf-routes-test", name: "OpenRouter PDF routes test", instructions: "Reply briefly.", model: MODEL },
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

describe("residual 1: every enabled file-parser entry names a priced engine", () => {
  it.each([
    { name: "a native entry beside a file-parser entry with no engine", plugins: [fileParser("native"), fileParser()] },
    { name: "a cloudflare-ai entry beside a file-parser entry with no engine", plugins: [fileParser("cloudflare-ai"), fileParser()] },
    { name: "a file-parser entry with no engine beside a native entry", plugins: [fileParser(), fileParser("native")] },
    { name: "a native entry beside a file-parser entry with an empty pdf object", plugins: [fileParser("native"), { id: "file-parser", pdf: {} }] }
  ])("the hard input estimator refuses $name", ({ plugins }) => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins } });
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  // OpenRouter does not document how it merges two entries with the same plugin id, so a second entry is refused.
  it.each([
    { name: "two entries naming native and cloudflare-ai", plugins: [fileParser("native"), fileParser("cloudflare-ai")] },
    { name: "a native entry beside a disabled entry with no engine", plugins: [fileParser("native"), fileParser(undefined, false)] }
  ])("the hard input estimator refuses $name, as duplicate file-parser entries", ({ plugins }) => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins } });
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: a single native entry proceeds under a hard budget", () => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins: [fileParser("native")] } });
    expect(provider.hardBudget.estimateInputTokens(requestFor())).toBeGreaterThan(0);
  });
});

describe("residual 2: OpenRouter's other API hosts and a proxy in front of OpenRouter", () => {
  it.each([
    { name: "OpenRouter's EU in-region host", extra: { baseUrl: "https://eu.openrouter.ai/api/v1" } },
    { name: "OpenRouter's US in-region host", extra: { baseUrl: "https://us.openrouter.ai/api/v1" } },
    { name: "OpenRouter's US in-region host in upper case with a trailing dot", extra: { baseUrl: "https://US.OpenRouter.AI./api/v1" } },
    { name: "a proxy base URL with an openrouter: model id", extra: { id: `openrouter:${MODEL}`, baseUrl: "https://proxy.example/v1" } },
    { name: "a proxy base URL with the openRouter option", extra: { baseUrl: "https://proxy.example/v1", openRouter: { plugins: [fileParser("native")] } } }
  ])("the hard input estimator refuses a PDF with no priced engine on $name", ({ extra }) => {
    const r = recorder();
    const provider = chat(r.fetch, extra);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  it("a block-mode hard budget refuses a run through a proxy with an openrouter: model id before any fetch", async () => {
    const r = recorder();
    await expect(run(chat(r.fetch, { id: `openrouter:${MODEL}`, baseUrl: "https://proxy.example/v1" }), "block")).rejects.toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: a warn-mode budget through a proxy with an openrouter: model id sends the PDF", async () => {
    const r = recorder();
    await run(chat(r.fetch, { id: `openrouter:${MODEL}`, baseUrl: "https://proxy.example/v1" }), "warn");
    expect(r.bodies).toHaveLength(1);
  });

  it.each([
    { name: "another host whose provider id only contains openrouter", extra: { baseUrl: "https://compatible.example/v1" } },
    { name: "a host that ends in openrouter.ai without the dot boundary", extra: { baseUrl: "https://notopenrouter.ai/api/v1" } }
  ])("CONTROL: a PDF to $name proceeds under a hard budget", ({ extra }) => {
    const r = recorder();
    const provider = chat(r.fetch, extra);
    expect(provider.hardBudget.estimateInputTokens(requestFor())).toBeGreaterThan(0);
  });
});

describe("residual 3: other routes that send a PDF to OpenRouter", () => {
  it.each([
    { name: "a data PDF", content: INPUT },
    { name: "a PDF by URL", content: [{ type: "text", text: "Summarise the invoice." }, PDF_URL] as ContentPart[] }
  ])("Chat Completions with pdfAsImageUrl: the hard input estimator refuses $name", ({ content }) => {
    const r = recorder();
    const provider = chat(r.fetch, { pdfAsFilePart: false, pdfAsImageUrl: true });
    expect(() => provider.hardBudget.estimateInputTokens(requestFor(content))).toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: Chat Completions with pdfAsImageUrl and the native engine proceeds under a hard budget", () => {
    const r = recorder();
    const provider = chat(r.fetch, { pdfAsFilePart: false, pdfAsImageUrl: true, openRouter: { plugins: [fileParser("native")] } });
    expect(provider.hardBudget.estimateInputTokens(requestFor())).toBeGreaterThan(0);
  });

  it("CONTROL: Chat Completions with pdfAsImageUrl sends the PDF to OpenRouter with no budget", async () => {
    const r = recorder();
    await chat(r.fetch, { pdfAsFilePart: false, pdfAsImageUrl: true }).generate(requestFor());
    expect(r.bodies).toHaveLength(1);
  });

  const responses = (baseUrl: string) =>
    new models.StructuredResponsesProvider({ id: "responses-pdf", model: "openai/gpt-5.1", baseUrl, apiKey: "fixture", fetch: recorder().fetch } as never);
  const anthropic = (baseUrl: string) =>
    new models.AnthropicMessagesProvider({ id: "anthropic-pdf", model: "anthropic/claude-sonnet-4.5", baseUrl, authMode: "apiKey", token: () => "fixture", fetch: recorder().fetch } as never);

  const responsesProxy = () =>
    new models.StructuredResponsesProvider({ id: "openrouter:openai/gpt-5.1", model: "openai/gpt-5.1", baseUrl: "https://proxy.example/v1", apiKey: "fixture", fetch: recorder().fetch } as never);

  it.each([
    { name: "the Responses provider", make: () => responses(OPENROUTER) },
    { name: "the Responses provider on the EU host", make: () => responses("https://eu.openrouter.ai/api/v1") },
    { name: "the Responses provider on the US host", make: () => responses("https://us.openrouter.ai/api/v1") },
    { name: "the Responses provider through a proxy with an openrouter: model id", make: () => responsesProxy() },
    { name: "the Anthropic provider", make: () => anthropic("https://openrouter.ai/api") },
    { name: "the Anthropic provider on the EU host", make: () => anthropic("https://eu.openrouter.ai/api") }
  ])("$name pointed at OpenRouter: the hard input estimator refuses a PDF", ({ make }) => {
    const provider = make();
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(NO_ENGINE_ROUTE);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor([{ type: "text", text: "Read it." }, PDF_URL]))).toThrow(NO_ENGINE_ROUTE);
  });

  it.each([
    { name: "the Responses provider pointed at OpenRouter with text only", make: () => responses(OPENROUTER), content: "Hello" as string | ContentPart[] },
    { name: "the Anthropic provider pointed at OpenRouter with text only", make: () => anthropic("https://openrouter.ai/api"), content: "Hello" as string | ContentPart[] },
    { name: "the Responses provider on another host with a PDF", make: () => responses("https://compatible.example/v1"), content: INPUT },
    { name: "the Anthropic provider on another host with a PDF", make: () => anthropic("https://compatible.example"), content: INPUT }
  ])("CONTROL: $name proceeds under a hard budget", ({ make, content }) => {
    expect(make().hardBudget.estimateInputTokens(requestFor(content))).toBeGreaterThan(0);
  });
});

describe("a PDF whose media type does not say PDF, and the refusal advice off the direct route", () => {
  const PDF_DATA_URL = `data:application/pdf;base64,${ONE_PAGE_PDF}`;
  const disguisedFile: ContentPart = { type: "file", data: PDF_DATA_URL, mimeType: "application/octet-stream", filename: "a.pdf" };
  const disguisedImage: ContentPart = { type: "image", url: PDF_DATA_URL, mimeType: "image/png" };
  const textFile: ContentPart = { type: "file", data: Buffer.from("hello").toString("base64"), mimeType: "text/plain", filename: "a.txt" };

  it("the Responses provider pointed at OpenRouter refuses a PDF data URL in a file part with another media type", () => {
    const provider = new models.StructuredResponsesProvider({ id: "responses-pdf", model: "openai/gpt-5.1", baseUrl: OPENROUTER, apiKey: "fixture", fetch: recorder().fetch } as never);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor([{ type: "text", text: "Read it." }, disguisedFile]))).toThrow(NO_ENGINE_ROUTE);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor([{ type: "text", text: "Read it." }, textFile]))).toThrow(/Hard budgets cannot price a file part of media type "text\/plain" sent to OpenRouter by this provider/);
  });

  it("Chat Completions to OpenRouter refuses an image part whose URL is a PDF data URL", () => {
    const r = recorder();
    const provider = chat(r.fetch);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor([{ type: "text", text: "Read it." }, disguisedImage]))).toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  it.each([
    { name: "the EU in-region host", baseUrl: "https://eu.openrouter.ai/api/v1" },
    { name: "a proxy with the openRouter option", baseUrl: "https://proxy.example/v1" }
  ])("on $name the refusal says only a soft budget sends the PDF, as plugins are not sent there", ({ baseUrl }) => {
    const r = recorder();
    const provider = chat(r.fetch, { baseUrl, openRouter: { plugins: [fileParser("native")] } });
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(/This base URL gets no openRouter fields, which go only to https:\/\/openrouter\.ai\/api\/v1, so only a soft budget sends a PDF on it\./);
  });

  it("CONTROL: on the direct route the refusal carries no base URL sentence", () => {
    const r = recorder();
    const provider = chat(r.fetch);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).toThrow(NO_ENGINE);
    expect(() => provider.hardBudget.estimateInputTokens(requestFor())).not.toThrow(/This base URL/);
  });

  it("CONTROL: Chat Completions to OpenRouter sends a plain image under a hard budget", () => {
    const r = recorder();
    const provider = chat(r.fetch);
    const png: ContentPart = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
    expect(provider.hardBudget.estimateInputTokens(requestFor([{ type: "text", text: "Look." }, png]))).toBeGreaterThan(0);
  });
});
