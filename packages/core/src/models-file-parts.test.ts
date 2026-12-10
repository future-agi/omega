import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  StructuredResponsesProvider,
  createProviderFromModel,
  type AgentSpec,
  type ContentPart,
  type ModelRequest
} from "./index.js";
import { imageDimensionsFromBase64, RESPONSES_IMAGE_TOKEN_CEILING, responsesImageTokenUpperBound } from "./image-token-bound.js";
import {
  ANTHROPIC_IMAGE_TOKEN_CEILING,
  ANTHROPIC_PDF_PAGE_TOKEN_CEILING,
  pdfPageCountFromBase64
} from "./anthropic-media-token-bound.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger, OmegaSpendBudgetExceededError } from "./spend-budget.js";

type Body = Record<string, any>;
const PDF = "JVBERi0xLjQKJcOkw7zDtsOfCg==";
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const agent: AgentSpec = { id: "reader", name: "Reader", instructions: "Read.", model: "m", sandbox: { mode: "none" } };

function request(content: ContentPart[], extra: Partial<ModelRequest> = {}): ModelRequest {
  return { agent, messages: [{ role: "user", content }], tools: [], modalities: ["text"], ...extra };
}

function anthropic(bodies: Body[]): AnthropicMessagesProvider {
  return new AnthropicMessagesProvider({
    id: "claude",
    model: "claude-test",
    authMode: "apiKey",
    token: () => "test-key",
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Body);
      return Response.json({
        id: "msg",
        model: "claude-test",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 }
      });
    }) as typeof fetch
  });
}

function responsesFetch(bodies: Body[]): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return Response.json({ id: "resp", output_text: "ok", output: [], usage: { input_tokens: 1, output_tokens: 1 } });
  }) as typeof fetch;
}

describe("Anthropic file parts", () => {
  it("sends a PDF as a base64 document block, with the filename as its title", async () => {
    const bodies: Body[] = [];
    await anthropic(bodies).generate(request([
      { type: "text", text: "Summarise this." },
      { type: "file", mimeType: "application/pdf", data: PDF, filename: "invoice.pdf" }
    ]));
    expect(bodies[0]!.messages[0].content).toEqual([
      { type: "text", text: "Summarise this." },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: PDF }, title: "invoice.pdf", citations: { enabled: true } }
    ]);
  });

  it("sends a text file as a plain-text document and a PDF URL as a url document", async () => {
    const bodies: Body[] = [];
    await anthropic(bodies).generate(request([
      { type: "file", mimeType: "text/csv", data: Buffer.from("a,b\n1,2\n").toString("base64") },
      { type: "file", mimeType: "application/pdf", url: "https://example.test/a.pdf" }
    ]));
    expect(bodies[0]!.messages[0].content).toEqual([
      { type: "document", source: { type: "text", media_type: "text/plain", data: "a,b\n1,2\n" }, citations: { enabled: true } },
      { type: "document", source: { type: "url", url: "https://example.test/a.pdf" }, citations: { enabled: true } }
    ]);
  });

  it("refuses a file type Anthropic documents cannot carry instead of sending a label", async () => {
    const bodies: Body[] = [];
    await expect(anthropic(bodies).generate(request([{ type: "file", mimeType: "application/zip", data: "UEsDBA==" }])))
      .rejects.toThrow(/cannot send a file part of type application\/zip/);
    expect(bodies).toHaveLength(0);
  });
});

describe("OpenAI Responses file parts", () => {
  it("sends inline file data as a data URL with a filename", async () => {
    const bodies: Body[] = [];
    const provider = new StructuredResponsesProvider({ id: "r", model: "m", baseUrl: "https://example.test/v1", fetch: responsesFetch(bodies) });
    await provider.generate(request([
      { type: "file", mimeType: "application/pdf", data: PDF },
      { type: "file", mimeType: "application/pdf", data: PDF, filename: "invoice.pdf" },
      { type: "file", url: "https://example.test/a.pdf" }
    ]));
    expect(bodies[0]!.input[0].content).toEqual([
      { type: "input_file", filename: "file.pdf", file_data: `data:application/pdf;base64,${PDF}` },
      { type: "input_file", filename: "invoice.pdf", file_data: `data:application/pdf;base64,${PDF}` },
      { type: "input_file", file_url: "https://example.test/a.pdf" }
    ]);
  });
});

describe("openai: route temperature", () => {
  it("leaves out temperature for a model the registry marks temperature: no, and keeps it otherwise", async () => {
    const bodies: Body[] = [];
    const fetchImpl = responsesFetch(bodies);
    const refusing = createProviderFromModel("openai:gpt-5.5", { apiKey: "k", fetch: fetchImpl });
    const accepting = createProviderFromModel("openai:gpt-4o", { apiKey: "k", fetch: fetchImpl });
    await refusing.generate(request([{ type: "text", text: "hi" }], { temperature: 0.2 }));
    await accepting.generate(request([{ type: "text", text: "hi" }], { temperature: 0.2 }));
    expect(bodies[0]).not.toHaveProperty("temperature");
    expect(bodies[1]!.temperature).toBe(0.2);
  });
});

describe("Responses hard-budget image bound", () => {
  it.each([
    ["remote URL", "https://example.test/large.png", PIXEL],
    ["inline URL", `data:image/png;base64,${PIXEL}`, "bm90IGFuIGltYWdl"]
  ])("estimates the %s sent when both url and data are set", async (_label, url, data) => {
    const bodies: Body[] = [];
    const provider = new StructuredResponsesProvider({ id: "r", model: "m", baseUrl: "https://example.test/v1", fetch: responsesFetch(bodies) });
    const both = request([{ type: "image", mimeType: "image/png", url, data }]);
    const urlOnly = request([{ type: "image", mimeType: "image/png", url }]);
    expect(provider.hardBudget.estimateInputTokens(both)).toBe(provider.hardBudget.estimateInputTokens(urlOnly));
    await provider.generate(both);
    expect(bodies[0]!.input[0].content[0].image_url).toBe(url);
  });

  it("refuses a remote image with tiny inline data before mocked egress under a hard cap", async () => {
    const bodies: Body[] = [];
    const physical = new StructuredResponsesProvider({ id: "r", model: "m", baseUrl: "https://example.test/v1", fetch: responsesFetch(bodies) });
    const policy = {
      maxRunTokens: 20_000,
      reserveOutputTokens: 10,
      priceTable: { r: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } }
    };
    const provider = createSpendBudgetedModelProvider(physical, createSpendBudgetLedger({ policy }));
    // The cap admits this pixel alone, so a refusal must come from the selected remote source.
    await expect(provider.generate(request([{ type: "image", mimeType: "image/png", data: PIXEL }]))).resolves.toMatchObject({ content: "ok" });
    bodies.length = 0;
    const guarded = createSpendBudgetedModelProvider(physical, createSpendBudgetLedger({ policy }));
    await expect(guarded.generate(request([
      { type: "image", mimeType: "image/png", url: "https://example.test/large.png", data: PIXEL }
    ]))).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(bodies).toHaveLength(0);
  });

  it("reads PNG dimensions and bounds image tokens instead of refusing", () => {
    expect(imageDimensionsFromBase64(PIXEL)).toEqual({ width: 1, height: 1 });
    expect(imageDimensionsFromBase64(`data:image/png;base64,${PIXEL}`)).toEqual({ width: 1, height: 1 });
    expect(imageDimensionsFromBase64("bm90IGFuIGltYWdl")).toBeUndefined();
    const provider = new StructuredResponsesProvider({ id: "r", model: "m", baseUrl: "https://example.test/v1" });
    const text = provider.hardBudget.estimateInputTokens(request([{ type: "text", text: "What is this?" }]));
    const withImage = provider.hardBudget.estimateInputTokens(request([
      { type: "text", text: "What is this?" },
      { type: "image", mimeType: "image/png", data: PIXEL }
    ]));
    const pixelBound = responsesImageTokenUpperBound({ width: 1, height: 1 });
    expect(withImage).toBeGreaterThanOrEqual(text + pixelBound);
    expect(withImage).toBeLessThan(text + pixelBound + 200);
    const byUrl = provider.hardBudget.estimateInputTokens(request([{ type: "image", url: "https://example.test/a.png" }]));
    expect(byUrl).toBeGreaterThanOrEqual(RESPONSES_IMAGE_TOKEN_CEILING);
  });

  it("stays an upper bound for the documented worst cases", () => {
    // gpt-4o-mini tile pricing: 2,833 base + 5,667 per 512px tile; a 768x2048 image is 8 tiles.
    expect(responsesImageTokenUpperBound({ width: 768, height: 2048 })).toBeGreaterThanOrEqual(2_833 + 5_667 * 8);
    // Patch pricing: 30,000 patches at the largest documented multiplier (2.46).
    expect(responsesImageTokenUpperBound({ width: 32 * 200, height: 32 * 150 })).toBeGreaterThanOrEqual(Math.ceil(30_000 * 2.46));
    expect(responsesImageTokenUpperBound(undefined)).toBe(RESPONSES_IMAGE_TOKEN_CEILING);
  });
});

/** A minimal PDF whose page objects sit in the file body, uncompressed. */
function plainPdf(pages: number): string {
  const kids = Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ");
  const pageObjects = Array.from({ length: pages }, (_, i) =>
    `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n`).join("");
  const body = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages} >>\nendobj\n${pageObjects}trailer\n<< /Root 1 0 R >>\n%%EOF\n`;
  return Buffer.from(body, "latin1").toString("base64");
}

/** A PDF 1.5 file whose page tree and pages are compressed inside one object stream. */
function objectStreamPdf(pages: number): string {
  const kids = Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ");
  const objects = [`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
    ...Array.from({ length: pages }, () => "<< /Type/Page /Parent 2 0 R >>")].join("\n");
  const packed = deflateSync(Buffer.from(objects, "latin1"));
  const head = Buffer.from(`%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
    `9 0 obj\n<< /Type /ObjStm /N ${pages + 1} /First 0 /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`, "latin1");
  const tail = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return Buffer.concat([head, packed, tail]).toString("base64");
}

describe("Anthropic hard-budget document and image bounds", () => {
  const budget = (provider: AnthropicMessagesProvider, maxRunTokens: number) =>
    createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({
      policy: { maxRunTokens, reserveOutputTokens: 10, priceTable: { claude: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }
    }));

  it("refuses a PDF given by URL before mocked egress under a hard cap", async () => {
    const bodies: Body[] = [];
    const physical = anthropic(bodies);
    const part: ContentPart = { type: "file", mimeType: "application/pdf", url: "https://example.test/annual-report.pdf" };
    expect(() => physical.hardBudget.estimateInputTokens(request([{ type: "text", text: "Summarise." }, part])))
      .toThrow(/PDF given by URL/);
    await expect(budget(physical, 50_000).generate(request([{ type: "text", text: "Summarise." }, part])))
      .rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(bodies).toHaveLength(0);
    // Without a hard budget the document is still sent by URL.
    await physical.generate(request([part]));
    expect(bodies[0]!.messages[0].content[0].source).toEqual({ type: "url", url: "https://example.test/annual-report.pdf" });
  });

  it("charges an inline PDF a per-page ceiling, not its byte count", () => {
    const provider = anthropic([]);
    const text = provider.hardBudget.estimateInputTokens(request([{ type: "text", text: "Summarise." }]));
    const pdf = plainPdf(3);
    expect(pdfPageCountFromBase64(pdf)).toBe(3);
    const withPdf = provider.hardBudget.estimateInputTokens(request([
      { type: "text", text: "Summarise." },
      { type: "file", mimeType: "application/pdf", data: pdf }
    ]));
    expect(withPdf).toBeGreaterThanOrEqual(text + 3 * ANTHROPIC_PDF_PAGE_TOKEN_CEILING);
    expect(withPdf).toBeLessThan(text + 3 * ANTHROPIC_PDF_PAGE_TOKEN_CEILING + pdf.length + 200);
  });

  it("reads the page count inside a compressed object stream", () => {
    expect(pdfPageCountFromBase64(objectStreamPdf(4))).toBe(4);
    expect(pdfPageCountFromBase64(`data:application/pdf;base64,${plainPdf(2)}`)).toBe(2);
  });

  it("refuses an inline PDF whose page count it cannot read, before mocked egress", async () => {
    const bodies: Body[] = [];
    const physical = anthropic(bodies);
    expect(pdfPageCountFromBase64(PDF)).toBeUndefined();
    expect(pdfPageCountFromBase64("bm90IGEgcGRm")).toBeUndefined();
    const part: ContentPart = { type: "file", mimeType: "application/pdf", data: PDF };
    expect(() => physical.hardBudget.estimateInputTokens(request([part]))).toThrow(/page count/);
    await expect(budget(physical, 1_000_000).generate(request([part]))).rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(bodies).toHaveLength(0);
  });

  it("charges an image given by URL Anthropic's largest per-image visual-token count", () => {
    const provider = anthropic([]);
    const byUrl = provider.hardBudget.estimateInputTokens(request([{ type: "image", mimeType: "image/png", url: "https://example.test/big.png" }]));
    expect(byUrl).toBeGreaterThanOrEqual(ANTHROPIC_IMAGE_TOKEN_CEILING);
    // A text/* document is its own text, already counted byte for byte.
    const note = Buffer.from("plain notes", "utf8").toString("base64");
    expect(() => provider.hardBudget.estimateInputTokens(request([{ type: "file", mimeType: "text/plain", data: note }]))).not.toThrow();
  });
});
