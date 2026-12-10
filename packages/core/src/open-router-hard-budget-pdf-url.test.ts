import { describe, expect, it } from "vitest";
import { chatCompletionsModel, runAgent } from "./framework.js";
import * as models from "./models.js";
import type { ContentPart, JsonObject, ModelRequest } from "./types.js";

// A PDF given by an https URL in an image part (not a data: URL) on OpenRouter's default Chat route. With no
// file-parser engine OpenRouter can parse a PDF with mistral-ocr, billed per page
// (https://openrouter.ai/docs/guides/overview/multimodal/pdfs), so a hard budget refuses the request before any fetch
// when an image part's URL path ends in .pdf (case-insensitive, query and fragment ignored) or its media type says PDF.
const OPENROUTER = "https://openrouter.ai/api/v1";
const MODEL = "meta-llama/llama-3.3-70b-instruct";
const NO_ENGINE = /Hard budgets cannot price a PDF sent to OpenRouter with no file-parser engine, which falls back to mistral-ocr, billed per page; pick the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
const NO_ENGINE_ROUTE = /Hard budgets cannot price a PDF sent to OpenRouter by this provider \(.+\), which sends no file-parser engine, so OpenRouter can fall back to mistral-ocr, billed per page; send the PDF with chatCompletionsModel and the cloudflare-ai or native engine \(openRouter\.plugins file-parser\), or use a soft budget\./;
// A one-page PDF, copied from open-router-hard-budget-pdf-routes.test.ts so this file is self-contained.
const ONE_PAGE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
  "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1").toString("base64");
const PDF: ContentPart = { type: "file", data: ONE_PAGE_PDF, mimeType: "application/pdf", filename: "invoice.pdf" };
const INPUT: ContentPart[] = [{ type: "text", text: "Summarise the invoice." }, PDF];

const image = (url: string, mimeType = "image/png"): ContentPart => ({ type: "image", url, mimeType });
const withImage = (part: ContentPart): ContentPart[] => [{ type: "text", text: "Read it." }, part];
const PDF_URL_IMAGE = image("https://files.example/invoice.pdf");

function requestFor(content: string | ContentPart[] = INPUT): ModelRequest {
  return {
    agent: { id: "open-router-pdf-url-test", name: "OpenRouter PDF URL test", instructions: "Reply briefly.", model: MODEL },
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

function run(provider: models.ModelProvider, mode: "block" | "warn", input: ContentPart[]) {
  return runAgent({ name: "Budgeted", instructions: "Reply briefly.", model: provider.id }, input, {
    providers: [provider], autoTracing: false,
    spendBudget: { mode, maxRunTokens: 100_000, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
  });
}

const fileParser = (engine?: string, enabled?: boolean) => ({
  id: "file-parser", ...(enabled === undefined ? {} : { enabled }), ...(engine === undefined ? {} : { pdf: { engine } })
});

const responses = (baseUrl: string) =>
  new models.StructuredResponsesProvider({ id: "responses-pdf", model: "openai/gpt-5.1", baseUrl, apiKey: "fixture", fetch: recorder().fetch } as never);

const PROVIDERS = [
  { route: "with pdfAsFilePart off", extra: { pdfAsFilePart: false } },
  { route: "with the default pdfAsFilePart helper", extra: {} }
];

describe("a PDF by https URL in an image part on OpenRouter's default Chat route", () => {
  const cases = [
    { name: "whose URL path ends in .pdf", part: PDF_URL_IMAGE },
    { name: "whose URL path ends in .PDF with a query and a fragment", part: image("https://files.example/Invoice.PDF?sig=abc#page=2") },
    { name: "whose media type is application/pdf", part: image("https://files.example/doc", "application/pdf") }
  ];
  for (const { route, extra } of PROVIDERS) {
    it.each(cases)(`${route}: the hard input estimator refuses an image part $name with no engine and sends nothing`, ({ part }) => {
      const r = recorder();
      const provider = chat(r.fetch, extra);
      expect(() => provider.hardBudget.estimateInputTokens(requestFor(withImage(part)))).toThrow(NO_ENGINE);
      expect(r.bodies).toHaveLength(0);
    });
  }

  it("a block-mode hard budget refuses a run with a .pdf image URL to OpenRouter before any fetch", async () => {
    const r = recorder();
    await expect(run(chat(r.fetch, { pdfAsFilePart: false }), "block", withImage(PDF_URL_IMAGE))).rejects.toThrow(NO_ENGINE);
    expect(r.bodies).toHaveLength(0);
  });

  it("the Responses provider pointed at OpenRouter refuses an image part whose URL path ends in .pdf", () => {
    expect(() => responses(OPENROUTER).hardBudget.estimateInputTokens(requestFor(withImage(PDF_URL_IMAGE)))).toThrow(NO_ENGINE_ROUTE);
  });
});

describe("CONTROL: image URLs that are not a PDF, a priced engine, another host, and no budget", () => {
  const notPdf = [
    { name: "a .png whose name contains pdf", part: image("https://files.example/pdf-guide.png") },
    { name: "a .png whose name ends in .pdf.png", part: image("https://files.example/invoice.pdf.png") },
    { name: "a URL whose query alone names a .pdf", part: image("https://files.example/view?file=invoice.pdf") }
  ];
  for (const { route, extra } of PROVIDERS) {
    it.each(notPdf)(`CONTROL: ${route}, an image part with $name proceeds under a hard budget`, ({ part }) => {
      const r = recorder();
      const provider = chat(r.fetch, extra);
      expect(provider.hardBudget.estimateInputTokens(requestFor(withImage(part)))).toBeGreaterThan(0);
      expect(r.bodies).toHaveLength(0);
    });
  }

  it("CONTROL: a .pdf image URL to OpenRouter with the native file-parser engine proceeds under a hard budget", () => {
    const r = recorder();
    const provider = chat(r.fetch, { pdfAsFilePart: false, openRouter: { plugins: [fileParser("native")] } });
    expect(provider.hardBudget.estimateInputTokens(requestFor(withImage(PDF_URL_IMAGE)))).toBeGreaterThan(0);
  });

  it("CONTROL: a .pdf image URL to a non-OpenRouter host proceeds under a hard budget", () => {
    const r = recorder();
    const provider = chat(r.fetch, { pdfAsFilePart: false, baseUrl: "https://compatible.example/v1" });
    expect(provider.hardBudget.estimateInputTokens(requestFor(withImage(PDF_URL_IMAGE)))).toBeGreaterThan(0);
  });

  it("CONTROL: with no budget, generate() sends the .pdf image URL request to OpenRouter", async () => {
    const r = recorder();
    await chat(r.fetch, { pdfAsFilePart: false }).generate(requestFor(withImage(PDF_URL_IMAGE)));
    expect(r.bodies).toHaveLength(1);
  });
});
