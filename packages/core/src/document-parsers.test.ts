import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Modality, ModelProvider, ModelRequest } from "./types.js";

type Module = typeof import("./document-parsers.js");
let mod: Module;
// Imported per test so that, before the module exists, every test fails by its own name.
beforeEach(async () => {
  mod = await import("./document-parsers.js");
});

const SECRET_TEXT = "Confidential invoice 4417 total 981.20";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const SCAN_PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<</Type/Catalog>>\nendobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");

/** A minimal text PDF, one uncompressed content stream per page; an empty string is an image-only page. */
function buildPdf(pages: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  const fontRef = 3 + pages.length * 2;
  objects.push("<</Type/Catalog/Pages 2 0 R>>");
  objects.push(`<</Type/Pages/Kids[${kids}]/Count ${pages.length}/Resources<</Font<</F1 ${fontRef} 0 R>>>>>>`);
  pages.forEach((text, index) => {
    objects.push(`<</Type/Page/Parent 2 0 R/Contents ${4 + index * 2} 0 R>>`);
    const stream = text === "" ? "q Q" : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  let pdf = "%PDF-1.4\n";
  objects.forEach((body, index) => { pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  pdf += `trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

function fakeModel(reply: string | (() => string), supports: Modality[] = ["text", "image", "file"]) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fake-vision",
    supports,
    async generate(request) {
      requests.push(request);
      return { content: typeof reply === "function" ? reply() : reply };
    }
  };
  return { provider, requests };
}

interface Call { url: string; init: RequestInit & { headers?: Record<string, string> } }
type Canned = Response | ((call: Call) => Response);

/** Replays canned responses in order and records every call. */
function fakeFetch(...canned: Canned[]) {
  const calls: Call[] = [];
  const send = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = { url: String(url), init: (init ?? {}) as Call["init"] };
    calls.push(call);
    const next = canned[Math.min(calls.length - 1, canned.length - 1)]!;
    return typeof next === "function" ? next(call) : next.clone();
  };
  return { fetch: send as typeof fetch, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const instant = async (): Promise<void> => {};
const failure = async (work: Promise<unknown>): Promise<Error & { code?: string; parser?: string; status?: number }> => {
  try { await work; } catch (error) { return error as Error; }
  throw new Error("expected a rejection");
};

describe("vision ocr parser", () => {
  it("vision ocr sends an image as an image part and returns one page", async () => {
    const { provider, requests } = fakeModel(JSON.stringify({ pages: [{ page: 1, text: SECRET_TEXT }] }));
    const parser = mod.visionOcrParser({ model: provider });
    expect(parser.name).toBe("vision-ocr");
    const docs = await parser.parse({ bytes: PNG, mimeType: "image/png", filename: "scan.png", source: "scan.png" });
    expect(docs).toEqual([{ pageContent: SECRET_TEXT, metadata: { source: "scan.png", page: 1, totalPages: 1, parser: "vision-ocr" } }]);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.tools).toEqual([]);
    expect(request.modalities).toEqual(["text", "image"]);
    expect(request.agent.model).toBe("fake-vision");
    const content = request.messages[0]!.content as { type: string; text?: string; data?: string; mimeType?: string }[];
    expect(content[0]).toMatchObject({ type: "text", text: mod.VISION_OCR_PROMPT });
    expect(content[1]).toMatchObject({ type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") });
  });

  it("vision ocr sends a scanned pdf as a file part and returns pages in page order", async () => {
    const { provider, requests } = fakeModel("```json\n" + JSON.stringify({ pages: [{ page: 2, text: "second" }, { page: 1, text: "first" }, { page: 3, text: "  " }] }) + "\n```");
    const docs = await mod.visionOcrParser({ model: provider, modelId: "ocr-model" }).parse({ bytes: SCAN_PDF, mimeType: "application/pdf", filename: "scan.pdf" });
    expect(docs.map(d => [d.pageContent, d.metadata.page])).toEqual([["first", 1], ["second", 2]]);
    expect(docs[0]!.metadata).toEqual({ page: 1, totalPages: 3, parser: "vision-ocr" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.modalities).toEqual(["text", "file"]);
    expect(requests[0]!.agent.model).toBe("ocr-model");
    const content = requests[0]!.messages[0]!.content as { type: string; mimeType?: string; filename?: string }[];
    expect(content[1]).toMatchObject({ type: "file", mimeType: "application/pdf", filename: "scan.pdf" });
  });

  it("textFirst returns the text layer of a text pdf without a model call", async () => {
    const { provider, requests } = fakeModel("{}");
    const parser = mod.visionOcrParser({ model: provider });
    const text = await parser.parse({ bytes: buildPdf(["Kestrel report", "Revenue grew"]), mimeType: "application/pdf", source: "r.pdf" });
    expect(text.map(d => d.pageContent)).toEqual(["Kestrel report", "Revenue grew"]);
    expect(text[1]!.metadata).toEqual({ source: "r.pdf", page: 2, totalPages: 2, parser: "text" });
    expect(requests).toHaveLength(0);
    // A page without text sends the whole file to the model; so does textFirst: false.
    const partial = fakeModel(JSON.stringify({ pages: [{ page: 1, text: "ocr one" }, { page: 2, text: "ocr two" }] }));
    const mixed = await mod.visionOcrParser({ model: partial.provider }).parse({ bytes: buildPdf(["Kestrel report", ""]), mimeType: "application/pdf" });
    expect(mixed.map(d => d.pageContent)).toEqual(["ocr one", "ocr two"]);
    expect(partial.requests).toHaveLength(1);
    const off = fakeModel(JSON.stringify({ pages: [{ page: 1, text: "ocr" }] }));
    await mod.visionOcrParser({ model: off.provider, textFirst: false }).parse({ bytes: buildPdf(["Kestrel report"]), mimeType: "application/pdf" });
    expect(off.requests).toHaveLength(1);
  });

  it("a model without the needed modality fails with model_unsupported before any call", async () => {
    const noImage = fakeModel("{}", ["text", "file"]);
    const error = await failure(mod.visionOcrParser({ model: noImage.provider }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(error).toMatchObject({ name: "DocumentParseError", code: "model_unsupported", parser: "vision-ocr" });
    const noFile = fakeModel("{}", ["text", "image"]);
    expect(await failure(mod.visionOcrParser({ model: noFile.provider }).parse({ bytes: SCAN_PDF, mimeType: "application/pdf" }))).toMatchObject({ code: "model_unsupported" });
    expect(noImage.requests).toHaveLength(0);
    expect(noFile.requests).toHaveLength(0);
  });

  it("an over-cap or non-JSON ocr reply fails with a payload-free error", async () => {
    const big = fakeModel(JSON.stringify({ pages: [{ page: 1, text: SECRET_TEXT.repeat(10) }] }));
    const tooLarge = await failure(mod.visionOcrParser({ model: big.provider, maxOutputChars: 50 }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(tooLarge).toMatchObject({ code: "too_large" });
    for (const reply of [`not json ${SECRET_TEXT}`, JSON.stringify({ pages: [{ page: 0, text: SECRET_TEXT }] }), JSON.stringify({ pages: [{ page: 1, text: SECRET_TEXT }, { page: 1, text: "x" }] }),
      JSON.stringify({ pages: [{ page: 1, text: 5 }] }), JSON.stringify({ pages: [{ page: 3, text: SECRET_TEXT }] })]) {
      const model = fakeModel(reply);
      const error = await failure(mod.visionOcrParser({ model: model.provider, maxPages: 2 }).parse({ bytes: PNG, mimeType: "image/png" }));
      expect(error).toMatchObject({ name: "DocumentParseError", code: "invalid_output" });
      expect(error.message).not.toContain(SECRET_TEXT);
      expect(error.message).not.toContain("4417");
    }
    const throwing: ModelProvider = { id: "x", supports: ["text", "image"], async generate() { throw new Error(SECRET_TEXT); } };
    const failed = await failure(mod.visionOcrParser({ model: throwing }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(failed).toMatchObject({ code: "model_failed" });
    expect(failed.message).not.toContain("4417");
    expect((failed as { cause?: unknown }).cause).toBeUndefined();
  });
});

describe("hosted adapters", () => {
  it("llamaparse uploads the file, polls until COMPLETED and maps markdown pages", async () => {
    const { fetch, calls } = fakeFetch(
      json({ id: "job/1 x" }),
      json({ job: { status: "PENDING" } }),
      json({ job: { status: "RUNNING" } }),
      json({ job: { status: "COMPLETED" }, markdown: { pages: [
        { page_number: 2, markdown: "# Two", success: true }, { page_number: 1, markdown: "One", success: true }, { page_number: 3, markdown: "bad", success: false }] } })
    );
    const sleeps: number[] = [];
    const parser = mod.llamaParseParser({ apiKey: "test-key-1", fetch, sleep: async ms => { sleeps.push(ms); } });
    expect(parser.name).toBe("llamaparse");
    const docs = await parser.parse({ bytes: PNG, mimeType: "image/png", filename: "scan.png", source: "scan.png" });
    expect(docs).toEqual([
      { pageContent: "One", metadata: { source: "scan.png", page: 1, totalPages: 3, parser: "llamaparse", jobId: "job/1 x" } },
      { pageContent: "# Two", metadata: { source: "scan.png", page: 2, totalPages: 3, parser: "llamaparse", jobId: "job/1 x" } }
    ]);
    expect(sleeps).toEqual([2000, 2000]);
    expect(calls).toHaveLength(4);
    expect(calls[0]!.url).toBe("https://api.cloud.llamaindex.ai/api/v2/parse/upload");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toMatchObject({ authorization: "Bearer test-key-1" });
    const form = calls[0]!.init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const file = form.get("file") as File;
    expect(file.type).toBe("image/png");
    expect(file.name).toBe("scan.png");
    expect(JSON.parse(String(form.get("configuration")))).toEqual({ tier: "agentic", version: "latest" });
    expect(calls[1]!.url).toBe("https://api.cloud.llamaindex.ai/api/v2/parse/job%2F1%20x?expand=markdown");
    expect(calls[1]!.init.method ?? "GET").toBe("GET");
  });

  it("llamaparse FAILED job fails with job_failed and too many polls with timeout", async () => {
    const failed = fakeFetch(json({ id: "job-1" }), json({ job: { status: "FAILED", error_message: SECRET_TEXT } }));
    const error = await failure(mod.llamaParseParser({ apiKey: "test-key-1", fetch: failed.fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(error).toMatchObject({ name: "DocumentParseError", code: "job_failed", parser: "llamaparse" });
    expect(error.message).not.toContain("4417");
    expect(error.message).not.toContain("job-1");
    const pending = fakeFetch(json({ id: "job-2" }), json({ job: { status: "RUNNING" } }));
    const timedOut = await failure(mod.llamaParseParser({ apiKey: "test-key-1", fetch: pending.fetch, sleep: instant, maxPolls: 3 }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(timedOut).toMatchObject({ code: "timeout" });
    expect(pending.calls).toHaveLength(4);
  });

  it("azure posts the bytes, follows Operation-Location and splits content by page spans", async () => {
    const operation = "https://acct.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read/analyzeResults/op-1?api-version=2024-11-30";
    const content = "Page one text\nPage two text";
    const { fetch, calls } = fakeFetch(
      new Response(null, { status: 202, headers: { "Operation-Location": operation } }),
      json({ status: "running" }),
      json({ status: "succeeded", analyzeResult: { content, pages: [
        { pageNumber: 2, spans: [{ offset: 14, length: 13 }] }, { pageNumber: 1, spans: [{ offset: 0, length: 13 }] }] } })
    );
    const parser = mod.azureDocumentIntelligenceParser({ endpoint: "https://acct.cognitiveservices.azure.com/", apiKey: "test-key-2", fetch, sleep: instant });
    expect(parser.name).toBe("azure-document-intelligence");
    const docs = await parser.parse({ bytes: SCAN_PDF, mimeType: "application/pdf", source: "s.pdf" });
    expect(docs).toEqual([
      { pageContent: "Page one text", metadata: { source: "s.pdf", page: 1, totalPages: 2, parser: "azure-document-intelligence", modelId: "prebuilt-read" } },
      { pageContent: "Page two text", metadata: { source: "s.pdf", page: 2, totalPages: 2, parser: "azure-document-intelligence", modelId: "prebuilt-read" } }
    ]);
    expect(calls[0]!.url).toBe("https://acct.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read:analyze?api-version=2024-11-30&outputContentFormat=text&stringIndexType=utf16CodeUnit");
    expect(calls[0]!.init.headers).toMatchObject({ "Ocp-Apim-Subscription-Key": "test-key-2", "content-type": "application/pdf" });
    expect(calls[0]!.init.body).toBeInstanceOf(Uint8Array);
    expect(calls[1]!.url).toBe(operation);
    expect(calls[1]!.init.headers).toMatchObject({ "Ocp-Apim-Subscription-Key": "test-key-2" });
    // Without spans the page's lines are joined.
    const lines = fakeFetch(new Response(null, { status: 202, headers: { "Operation-Location": operation } }),
      json({ status: "succeeded", analyzeResult: { content: "x", pages: [{ pageNumber: 1, lines: [{ content: "a" }, { content: "b" }] }] } }));
    const byLines = await mod.azureDocumentIntelligenceParser({ endpoint: "https://acct.cognitiveservices.azure.com", apiKey: "test-key-2", fetch: lines.fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" });
    expect(byLines.map(d => d.pageContent)).toEqual(["a\nb"]);
    // A span outside the content is invalid output.
    const bad = fakeFetch(new Response(null, { status: 202, headers: { "Operation-Location": operation } }),
      json({ status: "succeeded", analyzeResult: { content: "short", pages: [{ pageNumber: 1, spans: [{ offset: 2, length: 99 }] }] } }));
    expect(await failure(mod.azureDocumentIntelligenceParser({ endpoint: "https://acct.cognitiveservices.azure.com", apiKey: "test-key-2", fetch: bad.fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" })))
      .toMatchObject({ code: "invalid_output" });
  });

  it("azure refuses an Operation-Location on another origin without sending the key", async () => {
    for (const location of ["https://evil.example.net/op/1", "http://acct.cognitiveservices.azure.com/op/1"]) {
      const { fetch, calls } = fakeFetch(new Response(null, { status: 202, headers: { "Operation-Location": location } }));
      const error = await failure(mod.azureDocumentIntelligenceParser({ endpoint: "https://acct.cognitiveservices.azure.com", apiKey: "test-key-2", fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" }));
      expect(error).toMatchObject({ code: "fetch_failed", parser: "azure-document-intelligence" });
      expect(calls).toHaveLength(1);
    }
  });

  it("a non-2xx response fails with fetch_failed and its status, never the body", async () => {
    const llama = fakeFetch(new Response(SECRET_TEXT, { status: 401 }));
    const first = await failure(mod.llamaParseParser({ apiKey: "test-key-1", fetch: llama.fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(first).toMatchObject({ code: "fetch_failed", status: 401 });
    expect(first.message).not.toContain("4417");
    expect(first.message).not.toContain("test-key-1");
    const azure = fakeFetch(new Response(SECRET_TEXT, { status: 429 }));
    const second = await failure(mod.azureDocumentIntelligenceParser({ endpoint: "https://acct.cognitiveservices.azure.com", apiKey: "test-key-2", fetch: azure.fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(second).toMatchObject({ code: "fetch_failed", status: 429 });
    const broken: typeof fetch = async () => { throw new Error(`${SECRET_TEXT} test-key-1`); };
    const third = await failure(mod.llamaParseParser({ apiKey: "test-key-1", fetch: broken, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(third).toMatchObject({ code: "fetch_failed" });
    expect(third.message).not.toContain("4417");
    expect(third.status).toBeUndefined();
  });
});

describe("limits, abort and options", () => {
  it("refuses bytes over maxBytes and unsupported media types before any request", async () => {
    const { fetch, calls } = fakeFetch(json({ id: "job-1" }));
    const llama = mod.llamaParseParser({ apiKey: "test-key-1", fetch, sleep: instant, maxBytes: 4 });
    expect(await failure(llama.parse({ bytes: PNG, mimeType: "image/png" }))).toMatchObject({ code: "too_large", parser: "llamaparse" });
    expect(await failure(mod.llamaParseParser({ apiKey: "test-key-1", fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "text/plain" }))).toMatchObject({ code: "unsupported_type" });
    const azure = mod.azureDocumentIntelligenceParser({ endpoint: "https://acct.cognitiveservices.azure.com", apiKey: "test-key-2", fetch, sleep: instant });
    expect(await failure(azure.parse({ bytes: PNG, mimeType: "image/webp" }))).toMatchObject({ code: "unsupported_type", parser: "azure-document-intelligence" });
    const model = fakeModel("{}");
    expect(await failure(mod.visionOcrParser({ model: model.provider, maxBytes: 4 }).parse({ bytes: PNG, mimeType: "image/png" }))).toMatchObject({ code: "too_large" });
    expect(await failure(mod.visionOcrParser({ model: model.provider }).parse({ bytes: PNG, mimeType: "application/zip" }))).toMatchObject({ code: "unsupported_type" });
    expect(calls).toHaveLength(0);
    expect(model.requests).toHaveLength(0);
    // An oversized response body is cut off before it is parsed.
    const huge = fakeFetch(new Response(JSON.stringify({ id: "x".repeat(500) }), { status: 200 }));
    expect(await failure(mod.llamaParseParser({ apiKey: "test-key-1", fetch: huge.fetch, sleep: instant, maxResponseBytes: 64 }).parse({ bytes: PNG, mimeType: "image/png" }))).toMatchObject({ code: "too_large" });
  });

  it("an aborted signal stops before the next request or poll", async () => {
    const early = new AbortController();
    early.abort();
    const first = fakeFetch(json({ id: "job-1" }));
    const llama = mod.llamaParseParser({ apiKey: "test-key-1", fetch: first.fetch, sleep: instant });
    expect(await failure(llama.parse({ bytes: PNG, mimeType: "image/png" }, { signal: early.signal }))).toMatchObject({ code: "aborted" });
    expect(first.calls).toHaveLength(0);
    const mid = new AbortController();
    const polls = fakeFetch(json({ id: "job-1" }), json({ job: { status: "RUNNING" } }));
    const sleeper = mod.llamaParseParser({ apiKey: "test-key-1", fetch: polls.fetch, sleep: async () => { mid.abort(); } });
    expect(await failure(sleeper.parse({ bytes: PNG, mimeType: "image/png" }, { signal: mid.signal }))).toMatchObject({ code: "aborted" });
    expect(polls.calls).toHaveLength(2);
    const model = fakeModel("{}");
    expect(await failure(mod.visionOcrParser({ model: model.provider }).parse({ bytes: PNG, mimeType: "image/png" }, { signal: early.signal }))).toMatchObject({ code: "aborted" });
    expect(model.requests).toHaveLength(0);
  });

  it("a non-boolean textFirst throws invalid_option and inherited options are ignored", async () => {
    const { provider } = fakeModel("{}");
    for (const build of [
      () => mod.visionOcrParser({ model: provider, maxPages: 0 }),
      () => mod.visionOcrParser({ model: provider, prompt: "" }),
      () => mod.visionOcrParser({} as never),
      () => mod.llamaParseParser({ apiKey: "" }),
      () => mod.llamaParseParser({ apiKey: "test-key-1", baseUrl: "https://x.example.com/?a=1" }),
      () => mod.llamaParseParser({ apiKey: "test-key-1", pollIntervalMs: 60_001 }),
      () => mod.azureDocumentIntelligenceParser({ endpoint: "http://acct.example.com", apiKey: "test-key-2" }),
      () => mod.azureDocumentIntelligenceParser({ endpoint: "https://acct.example.com", apiKey: "test-key-2", modelId: "bad/id" })
    ]) {
      expect(build).toThrowError(expect.objectContaining({ name: "DocumentParseError", code: "invalid_option" }));
    }
    const inherited = Object.assign(Object.create({ textFirst: "yes", maxPages: -1, modelId: "bad/id" }), { model: provider });
    expect(() => mod.visionOcrParser(inherited)).not.toThrow();
    const inheritedKey = Object.create({ apiKey: "test-key-1" });
    expect(() => mod.llamaParseParser(inheritedKey)).toThrowError(expect.objectContaining({ code: "invalid_option" }));
  });

  it("parseDocumentFile infers the media type from the extension and sets metadata.source", async () => {
    expect(Object.isFrozen(mod.DOCUMENT_PARSER_MEDIA_TYPES)).toBe(true);
    expect(mod.DOCUMENT_PARSER_MEDIA_TYPES).toMatchObject({ ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".tif": "image/tiff", ".tiff": "image/tiff" });
    const dir = await mkdtemp(join(tmpdir(), "document-parsers-"));
    try {
      const seen: { bytes: number; mimeType: string; filename?: string; source?: string }[] = [];
      const parser = { name: "stand-in", async parse(input: { bytes: Uint8Array; mimeType: string; filename?: string; source?: string }) {
        seen.push({ bytes: input.bytes.length, mimeType: input.mimeType, ...(input.filename === undefined ? {} : { filename: input.filename }), ...(input.source === undefined ? {} : { source: input.source }) });
        return [{ pageContent: "text", metadata: { source: input.source } }];
      } };
      const path = join(dir, "scan.PNG");
      await writeFile(path, PNG);
      const docs = await mod.parseDocumentFile(path, parser);
      expect(docs[0]!.metadata.source).toBe(path);
      expect(seen[0]).toMatchObject({ bytes: PNG.length, mimeType: "image/png", filename: "scan.PNG", source: path });
      await mod.parseDocumentFile(path, parser, { source: "named.png", mimeType: "image/jpeg" });
      expect(seen[1]).toMatchObject({ mimeType: "image/jpeg", source: "named.png" });
      const odd = join(dir, "notes.txt");
      await writeFile(odd, "hello");
      expect(await failure(mod.parseDocumentFile(odd, parser))).toMatchObject({ code: "unsupported_type", parser: "file" });
      expect(await failure(mod.parseDocumentFile(path, parser, { maxBytes: 3 }))).toMatchObject({ code: "too_large", parser: "file" });
      expect(seen).toHaveLength(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("redirects, class parsers, reply parts and option checks", () => {
  it("hosted requests refuse to follow redirects", async () => {
    const llama = fakeFetch(json({ id: "job-1" }), json({ job: { status: "COMPLETED" }, markdown: { pages: [{ page_number: 1, markdown: "One", success: true }] } }));
    await mod.llamaParseParser({ apiKey: "test-key-1", fetch: llama.fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" });
    expect(llama.calls).toHaveLength(2);
    for (const call of llama.calls) expect(call.init.redirect).toBe("error");
    const operation = "https://acct.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read/analyzeResults/op-1";
    const azure = fakeFetch(new Response(null, { status: 202, headers: { "Operation-Location": operation } }),
      json({ status: "succeeded", analyzeResult: { content: "x", pages: [{ pageNumber: 1, lines: [{ content: "a" }] }] } }));
    await mod.azureDocumentIntelligenceParser({ endpoint: "https://acct.cognitiveservices.azure.com", apiKey: "test-key-2", fetch: azure.fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" });
    expect(azure.calls).toHaveLength(2);
    for (const call of azure.calls) expect(call.init.redirect).toBe("error");
  });

  it("parseDocumentFile calls a class-based parser's prototype parse", async () => {
    class StandIn {
      readonly name = "class-stand-in";
      readonly label = "from-this";
      async parse(input: { bytes: Uint8Array; mimeType: string; source?: string }) {
        return [{ pageContent: this.label, metadata: { source: input.source, mimeType: input.mimeType } }];
      }
    }
    const dir = await mkdtemp(join(tmpdir(), "document-parsers-class-"));
    try {
      const path = join(dir, "scan.png");
      await writeFile(path, PNG);
      const docs = await mod.parseDocumentFile(path, new StandIn());
      expect(docs).toEqual([{ pageContent: "from-this", metadata: { source: path, mimeType: "image/png" } }]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("vision ocr skips non-text reply parts", async () => {
    const provider: ModelProvider = {
      id: "parts-vision",
      supports: ["text", "image"],
      async generate() {
        return { content: [{ type: "event", name: "progress", payload: { step: 1 } }, { type: "text", text: JSON.stringify({ pages: [{ page: 1, text: "from parts" }] }) }] };
      }
    };
    const docs = await mod.visionOcrParser({ model: provider }).parse({ bytes: PNG, mimeType: "image/png" });
    expect(docs.map(d => d.pageContent)).toEqual(["from parts"]);
  });

  it("vision ocr refuses tiff with unsupported_type before any model call", async () => {
    const model = fakeModel(JSON.stringify({ pages: [{ page: 1, text: "tiff text" }] }));
    const error = await failure(mod.visionOcrParser({ model: model.provider }).parse({ bytes: PNG, mimeType: "image/tiff" }));
    expect(error).toMatchObject({ name: "DocumentParseError", code: "unsupported_type", parser: "vision-ocr" });
    expect(model.requests).toHaveLength(0);
  });

  it("a non-boolean textFirst throws a TypeError without echoing the value", () => {
    const { provider } = fakeModel("{}");
    for (const value of ["yes-please", 1, null, "true"]) {
      let thrown: unknown;
      try { mod.visionOcrParser({ model: provider, textFirst: value as unknown as boolean }); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toBe("visionOcrParser: textFirst must be true or false.");
      expect((thrown as Error).message).not.toContain("yes-please");
    }
    expect(() => mod.visionOcrParser({ model: provider, textFirst: false })).not.toThrow();
    expect(() => mod.visionOcrParser({ model: provider })).not.toThrow();
  });

  it("llamaparse duplicate page numbers fail with invalid_output", async () => {
    const { fetch } = fakeFetch(json({ id: "job-1" }), json({ job: { status: "COMPLETED" }, markdown: { pages: [
      { page_number: 1, markdown: "One", success: true }, { page_number: 1, markdown: SECRET_TEXT, success: true }] } }));
    const error = await failure(mod.llamaParseParser({ apiKey: "test-key-1", fetch, sleep: instant }).parse({ bytes: PNG, mimeType: "image/png" }));
    expect(error).toMatchObject({ name: "DocumentParseError", code: "invalid_output", parser: "llamaparse" });
    expect(error.message).not.toContain("4417");
  });
});
