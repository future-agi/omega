import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import { createOmega } from "./framework.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import type { ModelProvider, ModelRequest } from "./types.js";

/**
 * PDF input on Gemini's OpenAI-compatible endpoints (Gemini API and Vertex AI). The portable Chat Completions
 * schema has no file part, and Gemini refuses `{"type":"file"}` ("Invalid content part type: file", checked
 * 2026-10-09), but it reads a PDF sent as an `image_url` data URL. Those routes opt in: they declare `file` and
 * send a PDF that way. Every other compatible route keeps text and images only, and a non-PDF file stays a label.
 */
const PDF = "JVBERi0xLjQK";
const captureOn = (make: (fetch: typeof globalThis.fetch) => ModelProvider) => {
  const sent: Array<{ messages: Array<{ content: unknown }> }> = [];
  const provider = make((async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  }) as typeof globalThis.fetch);
  return { provider, sent };
};
const request = (parts: unknown[]): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "x", model: "m" },
  messages: [{ role: "user", content: parts }],
  tools: [],
  modalities: ["text", "file"]
} as unknown as ModelRequest);
const pdfPart = { type: "file", data: PDF, mimeType: "application/pdf", filename: "note.pdf" };

describe("Chat Completions: PDF parts on Gemini's compatible endpoints", () => {
  for (const spec of ["google:gemini-2.5-flash", "gemini:gemini-3.5-flash"]) {
    it(`${spec} declares file and sends a PDF as an image_url data URL`, async () => {
      const { provider, sent } = captureOn((fetch) => createProviderFromModel(spec, { env: { GEMINI_API_KEY: "k" }, fetch }));
      expect(provider.supports).toContain("file");
      await provider.generate(request([{ type: "text", text: "read it" }, pdfPart]));
      expect(sent[0]!.messages.at(-1)!.content).toEqual([
        { type: "text", text: "read it" },
        { type: "image_url", image_url: { url: `data:application/pdf;base64,${PDF}` } }
      ]);
    });
  }

  it("the Vertex compatible route does the same", async () => {
    const { provider, sent } = captureOn((fetch) => createVertexGeminiProvider({
      serviceAccount: { client_email: "svc@p.iam.gserviceaccount.com", private_key: "unused" },
      project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok", fetch
    } as never));
    expect(provider.supports).toContain("file");
    await provider.generate(request([pdfPart]));
    expect(sent[0]!.messages.at(-1)!.content).toEqual([{ type: "image_url", image_url: { url: `data:application/pdf;base64,${PDF}` } }]);
  });

  it("a PDF by URL is sent as that URL; a non-PDF file stays a text label with no bytes", async () => {
    const { provider, sent } = captureOn((fetch) => createProviderFromModel("google:gemini-2.5-flash", { env: { GEMINI_API_KEY: "k" }, fetch }));
    await provider.generate(request([
      { type: "file", url: "https://example.test/doc.pdf", mimeType: "application/pdf" },
      { type: "file", data: "UEsDBA==", mimeType: "application/zip", filename: "a.zip" }
    ]));
    const content = sent[0]!.messages.at(-1)!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(content[0]).toEqual({ type: "image_url", image_url: { url: "https://example.test/doc.pdf" } });
    expect(content[1]!.type).toBe("text");
    expect(JSON.stringify(content[1])).not.toContain("UEsDBA==");
  });

  it("every other compatible route keeps text and images only, and a PDF stays a label", async () => {
    for (const spec of ["xai:grok-4.3", "groq:qwen/qwen3.8-27b", "fireworks-ai:accounts/fireworks/models/kimi-k3"]) {
      const { provider, sent } = captureOn((fetch) => createProviderFromModel(spec, { env: { XAI_API_KEY: "k", GROQ_API_KEY: "k", FIREWORKS_API_KEY: "k", OMEGA_MODEL_RETRY: "off" }, fetch }));
      expect(provider.supports).not.toContain("file");
      await provider.generate(request([pdfPart]));
      expect(JSON.stringify(sent[0]!.messages.at(-1)!.content)).not.toContain(PDF);
    }
    const plain = new ChatCompletionsCompatibleProvider({ id: "x", model: "m", baseUrl: "http://127.0.0.1:1" });
    expect(plain.supports).toEqual(["text", "image"]);
  });
});

/**
 * OpenRouter reads a PDF sent as an OpenAI-style `file` part, `{ type: "file", file: { filename, file_data } }`,
 * with `file_data` a base64 data URL or the PDF's https URL (probed 2026-10-13: the shape is accepted and
 * priced, "This request requires at least $0.50 in balance for files", while `image_url` with a PDF is refused
 * by the upstream model: "Invalid image URL ... Expected a base64-encoded data URL with an image MIME type").
 */
describe("Chat Completions: PDF parts on OpenRouter", () => {
  it("declares file and sends a PDF as a file part with its filename and a data URL", async () => {
    const { provider, sent } = captureOn((fetch) => createProviderFromModel("openrouter:openai/gpt-4o-mini", { env: { OPENROUTER_API_KEY: "k", OMEGA_MODEL_RETRY: "off" }, fetch }));
    expect(provider.supports).toContain("file");
    await provider.generate(request([{ type: "text", text: "read it" }, pdfPart]));
    expect(sent[0]!.messages.at(-1)!.content).toEqual([
      { type: "text", text: "read it" },
      { type: "file", file: { filename: "note.pdf", file_data: `data:application/pdf;base64,${PDF}` } }
    ]);
  });

  it("a PDF by URL is sent as that URL, an unnamed PDF gets a name, and a non-PDF file stays a label", async () => {
    const { provider, sent } = captureOn((fetch) => createProviderFromModel("openrouter:openai/gpt-4o-mini", { env: { OPENROUTER_API_KEY: "k", OMEGA_MODEL_RETRY: "off" }, fetch }));
    await provider.generate(request([
      { type: "file", url: "https://example.test/doc.pdf", mimeType: "application/pdf" },
      { type: "file", data: PDF, mimeType: "application/pdf" },
      { type: "file", data: "UEsDBA==", mimeType: "application/zip", filename: "a.zip" }
    ]));
    const content = sent[0]!.messages.at(-1)!.content as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({ type: "file", file: { filename: "doc.pdf", file_data: "https://example.test/doc.pdf" } });
    expect(content[1]).toEqual({ type: "file", file: { filename: "document.pdf", file_data: `data:application/pdf;base64,${PDF}` } });
    expect(content[2]!["type"]).toBe("text");
    expect(JSON.stringify(content[2])).not.toContain("UEsDBA==");
  });

  it("a real image beside the PDF still goes out as image_url", async () => {
    const { provider, sent } = captureOn((fetch) => createProviderFromModel("openrouter:openai/gpt-4o-mini", { env: { OPENROUTER_API_KEY: "k", OMEGA_MODEL_RETRY: "off" }, fetch }));
    await provider.generate({ ...request([{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }, pdfPart]), modalities: ["text", "image", "file"] } as ModelRequest);
    const content = sent[0]!.messages.at(-1)!.content as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } });
    expect(content[1]!["type"]).toBe("file");
  });
});

/**
 * xAI, Groq and Fireworks have no PDF part on Chat Completions (probed 2026-10-13, every shape with a one-page
 * PDF): xAI answers "File content is not supported on /v1/chat/completions. Please use /v1/responses instead.";
 * Groq's schema allows only text and image_url parts; Fireworks refuses a `file` part, a PDF data URL
 * ("Unsupported URL scheme 'data'") and a PDF by URL ("Failed to decode image"). So these routes do not declare
 * `file`, and the runtime refuses a PDF loudly before any request instead of sending a label in its place.
 */
describe("Chat Completions: a PDF on a route with no file part is refused before any request", () => {
  for (const spec of ["xai:grok-4.20-0309-non-reasoning", "groq:openai/gpt-oss-20b", "fireworks-ai:accounts/fireworks/models/gpt-oss-120b"]) {
    it(spec, async () => {
      let requests = 0;
      const provider = createProviderFromModel(spec, {
        env: { XAI_API_KEY: "k", GROQ_API_KEY: "k", FIREWORKS_API_KEY: "k", OMEGA_MODEL_RETRY: "off" },
        fetch: (async () => { requests += 1; return Response.json({ choices: [{ message: { content: "ok" } }] }); }) as typeof globalThis.fetch
      });
      expect(provider.supports).not.toContain("file");
      const app = createOmega({ providers: [provider], agents: [{ id: "a", name: "a", instructions: "x", model: provider.id, modalities: ["text", "file"] }], defaultAgent: "a" });
      await expect(app.run([{ type: "text", text: "read it" }, pdfPart] as never)).rejects.toThrow(/does not support required modalities: file/);
      expect(requests).toBe(0);
    });
  }
});
