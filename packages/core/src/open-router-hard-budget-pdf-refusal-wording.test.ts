import { describe, expect, it } from "vitest";
import { chatCompletionsModel } from "./framework.js";
import * as models from "./models.js";
import type { ContentPart, JsonObject, ModelRequest } from "./types.js";

// A hard budget refuses a file part sent to OpenRouter with no priced file-parser engine. The refusal names what was
// refused: "a PDF" when the request carries one, otherwise "a file part of media type ..." or "a file part with no
// media type". Helpers are copied from open-router-hard-budget-pdf-routes.test.ts so this file stands alone; every fetch
// is a local stub and no request reaches a provider endpoint.
const OPENROUTER = "https://openrouter.ai/api/v1";
const MODEL = "meta-llama/llama-3.3-70b-instruct";
const NO_ENGINE = /Hard budgets cannot price a PDF sent to OpenRouter with no file-parser engine, which falls back to mistral-ocr, billed per page; pick the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
const NO_ENGINE_ROUTE = /Hard budgets cannot price a PDF sent to OpenRouter by this provider \(.+\), which sends no file-parser engine, so OpenRouter can fall back to mistral-ocr, billed per page; send the PDF with chatCompletionsModel and the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
const TEXT_PLAIN_ROUTE = /Hard budgets cannot price a file part of media type "text\/plain" sent to OpenRouter by this provider \(.+\), which sends no file-parser engine, so OpenRouter can fall back to mistral-ocr, billed per page; send the PDF with chatCompletionsModel and the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
const NO_MEDIA_TYPE_ROUTE = /a file part with no media type sent to OpenRouter by this provider/;
const NO_MEDIA_TYPE_CHAT = /Hard budgets cannot price a file part with no media type sent to OpenRouter with no file-parser engine, which falls back to mistral-ocr, billed per page; pick the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
const SAYS_PDF = /cannot price a PDF/;
const ONE_PAGE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
  "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1").toString("base64");
const PDF: ContentPart = { type: "file", data: ONE_PAGE_PDF, mimeType: "application/pdf", filename: "invoice.pdf" };
const HELLO = Buffer.from("hello").toString("base64");
const TEXT_FILE: ContentPart = { type: "file", data: HELLO, mimeType: "text/plain", filename: "a.txt" };
const NO_MIME_FILE = { type: "file", data: HELLO, filename: "a.bin" } as ContentPart;
const PARAM_CASE_FILE: ContentPart = { type: "file", data: HELLO, mimeType: "Text/Plain; charset=utf-8", filename: "a.txt" };
const DISGUISED_PDF: ContentPart = { type: "file", data: `data:application/pdf;base64,${ONE_PAGE_PDF}`, mimeType: "text/plain", filename: "a.txt" };

function requestFor(content: string | ContentPart[]): ModelRequest {
  return {
    agent: { id: "open-router-pdf-refusal-wording-test", name: "OpenRouter refusal wording test", instructions: "Reply briefly.", model: MODEL },
    messages: [{ role: "user", content }],
    tools: [],
    modalities: ["text", "file"]
  } as ModelRequest;
}

const withText = (...parts: ContentPart[]): ContentPart[] => [{ type: "text", text: "Read it." }, ...parts];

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

const fileParser = (engine?: string, enabled?: boolean) => ({
  id: "file-parser", ...(enabled === undefined ? {} : { enabled }), ...(engine === undefined ? {} : { pdf: { engine } })
});

const responses = (baseUrl: string) =>
  new models.StructuredResponsesProvider({ id: "responses-pdf", model: "openai/gpt-5.1", baseUrl, apiKey: "fixture", fetch: recorder().fetch } as never);
const anthropic = (baseUrl: string) =>
  new models.AnthropicMessagesProvider({ id: "anthropic-pdf", model: "anthropic/claude-sonnet-4.5", baseUrl, authMode: "apiKey", token: () => "fixture", fetch: recorder().fetch } as never);

/** Returns the refusal message thrown by the hard input estimator, or "" when it proceeds. */
function refusal(estimate: () => unknown): string {
  try {
    estimate();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const routeProviders = [
  { name: "the Responses provider", make: () => responses(OPENROUTER) },
  { name: "the Anthropic provider", make: () => anthropic("https://openrouter.ai/api") }
];

describe("the refusal names what was refused on a provider that sends no file-parser engine", () => {
  it.each(routeProviders)("$name pointed at OpenRouter names a text/plain file part by its media type, not as a PDF", ({ make }) => {
    const message = refusal(() => make().hardBudget.estimateInputTokens(requestFor(withText(TEXT_FILE))));
    expect(message).toMatch(TEXT_PLAIN_ROUTE);
    expect(message).not.toMatch(SAYS_PDF);
  });

  it.each(routeProviders)("$name pointed at OpenRouter names a file part with no media type as such, not as a PDF", ({ make }) => {
    const message = refusal(() => make().hardBudget.estimateInputTokens(requestFor(withText(NO_MIME_FILE))));
    expect(message).toMatch(NO_MEDIA_TYPE_ROUTE);
    expect(message).not.toMatch(SAYS_PDF);
  });

  it.each(routeProviders)("$name pointed at OpenRouter names a media type with parameters and mixed case by its lower-case essence", ({ make }) => {
    const message = refusal(() => make().hardBudget.estimateInputTokens(requestFor(withText(PARAM_CASE_FILE))));
    expect(message).toMatch(TEXT_PLAIN_ROUTE);
    expect(message).not.toMatch(/Text\/Plain|charset/);
  });

  it("CONTROL: the Responses provider pointed at OpenRouter names a PDF first when a request holds both a text/plain file part and a PDF", () => {
    const message = refusal(() => responses(OPENROUTER).hardBudget.estimateInputTokens(requestFor(withText(TEXT_FILE, PDF))));
    expect(message).toMatch(/cannot price a PDF sent to OpenRouter by this provider/);
    expect(message).not.toMatch(/media type "text\/plain"/);
  });

  it("CONTROL: the Responses provider pointed at OpenRouter still refuses a PDF file part as a PDF", () => {
    expect(() => responses(OPENROUTER).hardBudget.estimateInputTokens(requestFor(withText(PDF)))).toThrow(NO_ENGINE_ROUTE);
  });

  it("CONTROL: the Responses provider pointed at OpenRouter names a text/plain file part holding a PDF data URL as a PDF", () => {
    expect(() => responses(OPENROUTER).hardBudget.estimateInputTokens(requestFor(withText(DISGUISED_PDF)))).toThrow(/cannot price a PDF sent to OpenRouter by this provider/);
  });

  it("CONTROL: the Responses provider on a non-OpenRouter host proceeds with a text/plain file part under a hard budget", () => {
    expect(responses("https://compatible.example/v1").hardBudget.estimateInputTokens(requestFor(withText(TEXT_FILE)))).toBeGreaterThan(0);
  });

  it.each(routeProviders)("CONTROL: $name pointed at OpenRouter still refuses a text/plain file part under a hard budget", ({ make }) => {
    expect(() => make().hardBudget.estimateInputTokens(requestFor(withText(TEXT_FILE)))).toThrow(/Hard budgets cannot price/);
  });
});

describe("the refusal names what was refused on Chat Completions to OpenRouter", () => {
  it("Chat Completions with pdfAsImageUrl names a file part with no media type as such, not as a PDF", () => {
    const r = recorder();
    const provider = chat(r.fetch, { pdfAsFilePart: false, pdfAsImageUrl: true });
    const message = refusal(() => provider.hardBudget.estimateInputTokens(requestFor(withText(NO_MIME_FILE))));
    expect(message).toMatch(NO_MEDIA_TYPE_CHAT);
    expect(message).not.toMatch(SAYS_PDF);
    expect(r.bodies).toHaveLength(0);
  });

  // A tool result's image is not sent without the tool-image bridge, so a PDF image there is not what the screen refused.
  const withUnsentToolPdf = (): ModelRequest => ({
    ...requestFor(withText(NO_MIME_FILE)),
    messages: [
      { role: "user", content: withText(NO_MIME_FILE) },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "fetch_doc", arguments: {} }] },
      { role: "tool", name: "fetch_doc", toolCallId: "c1", content: [{ type: "image", url: "https://files.example/a.pdf" }] }
    ]
  } as ModelRequest);

  it("Chat Completions with pdfAsImageUrl and no tool-image bridge names the file part with no media type, not an unsent tool-result PDF image", () => {
    const r = recorder();
    const provider = chat(r.fetch, { pdfAsFilePart: false, pdfAsImageUrl: true });
    const message = refusal(() => provider.hardBudget.estimateInputTokens(withUnsentToolPdf()));
    expect(message).toMatch(NO_MEDIA_TYPE_CHAT);
    expect(message).not.toMatch(SAYS_PDF);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: Chat Completions with pdfAsImageUrl and the tool-image bridge refuses the sent tool-result PDF image as a PDF", () => {
    const r = recorder();
    const provider = chat(r.fetch, { pdfAsFilePart: false, pdfAsImageUrl: true, toolResultImageBridge: "user-message" });
    expect(() => provider.hardBudget.estimateInputTokens(withUnsentToolPdf())).toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: Chat Completions with pdfAsFilePart still refuses a PDF as a PDF with no file-parser engine", () => {
    const r = recorder();
    expect(() => chat(r.fetch).hardBudget.estimateInputTokens(requestFor(withText(PDF)))).toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  it("CONTROL: Chat Completions with pdfAsFilePart and the native engine proceeds with a PDF under a hard budget", () => {
    const r = recorder();
    const provider = chat(r.fetch, { openRouter: { plugins: [fileParser("native")] } });
    expect(provider.hardBudget.estimateInputTokens(requestFor(withText(PDF)))).toBeGreaterThan(0);
  });
});
