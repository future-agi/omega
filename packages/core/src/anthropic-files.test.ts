import { describe, expect, it } from "vitest";
import {
  AnthropicFilesError,
  AnthropicMessagesProvider,
  ProviderFileReferenceError,
  createAnthropicFiles,
  createProviderFromModel,
  createVertexAnthropicProvider,
  type ContentPart,
  type ModelRequest
} from "./index.js";

const AGENT = { id: "tester", instructions: "test" } as unknown as ModelRequest["agent"];
const MESSAGE = { id: "msg_1", model: "claude-test", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 2 } };
const FILE = { id: "file_011CNha8", type: "file", filename: "doc.pdf", mime_type: "application/pdf", size_bytes: 12, created_at: "2025-01-01T00:00:00Z", downloadable: false, expires_at: null };

interface Call { url: string; init: RequestInit }

function harness(answer: (call: Call, index: number) => Response, options: Partial<ConstructorParameters<typeof AnthropicMessagesProvider>[0]> = {}) {
  const calls: Call[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic",
    model: "claude-test",
    authMode: "apiKey",
    token: () => "key-1",
    contextManagement: false,
    fetch: (async (url: string, init: RequestInit) => {
      const call = { url: String(url), init };
      calls.push(call);
      return answer(call, calls.length - 1);
    }) as unknown as typeof fetch,
    ...options
  });
  return { provider, calls };
}

const request = (content: ContentPart[]): ModelRequest => ({
  agent: AGENT,
  messages: [{ role: "user", content }],
  tools: [],
  modalities: ["text", "image", "file"]
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("file ids in Anthropic messages", () => {
  it("sends an image part with providerFileId as a file source", async () => {
    const { provider, calls } = harness(() => json(MESSAGE));
    await provider.generate(request([{ type: "text", text: "see" }, { type: "image", providerFileId: "file_img1" }]));
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.messages[0].content[1]).toEqual({ type: "image", source: { type: "file", file_id: "file_img1" } });
    expect((calls[0]!.init.headers as Record<string, string>)["anthropic-beta"]).toBeUndefined();
  });

  it("sends a PDF file part with providerFileId as a document with the file source and title", async () => {
    const { provider, calls } = harness(() => json(MESSAGE));
    await provider.generate(request([{ type: "file", mimeType: "application/pdf", filename: "Q3 report", providerFileId: "file_pdf1" }]));
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.messages[0].content[0]).toEqual({ type: "document", source: { type: "file", file_id: "file_pdf1" }, title: "Q3 report" });
  });

  it("refuses a file id part with a type a document cannot hold", async () => {
    const { provider, calls } = harness(() => json(MESSAGE));
    await expect(provider.generate(request([{ type: "file", mimeType: "application/zip", providerFileId: "file_z" }]))).rejects.toThrow(/PDF or a text\/plain/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a file id part on Chat Completions, Responses and Vertex, naming the provider", async () => {
    const parts: ContentPart[][] = [
      [{ type: "image", providerFileId: "file_img1" }],
      [{ type: "file", mimeType: "application/pdf", providerFileId: "file_pdf1" }]
    ];
    let sent = 0;
    const fetch = (async () => { sent += 1; return json({}); }) as unknown as typeof globalThis.fetch;
    for (const content of parts) {
      const chat = createProviderFromModel("groq:llama-3.3-70b", { env: { GROQ_API_KEY: "k", OMEGA_MODEL_RETRY: "off" }, fetch });
      await expect(chat.generate(request(content))).rejects.toBeInstanceOf(ProviderFileReferenceError);
      const responses = createProviderFromModel("openai:gpt-4.1", { env: { OPENAI_API_KEY: "k", OMEGA_MODEL_RETRY: "off" }, fetch });
      await expect(responses.generate(request(content))).rejects.toThrow(/OpenAI Responses.*provider file id/);
      const vertex = createVertexAnthropicProvider({ project: "p", location: "global", model: "claude-test", tokenSource: async () => "t", fetch });
      await expect(vertex.generate(request(content))).rejects.toThrow(/vertex-anthropic.*Files API/);
    }
    expect(sent).toBe(0);
  });

  it("estimates a hard-budget input over file id parts without throwing", () => {
    const { provider } = harness(() => json(MESSAGE));
    const base = provider.hardBudget!.estimateInputTokens(request([{ type: "text", text: "x" }]));
    const withImage = provider.hardBudget!.estimateInputTokens(request([{ type: "text", text: "x" }, { type: "image", providerFileId: "file_i" }]));
    expect(withImage).toBeGreaterThan(base + 4_000);
    expect(() => provider.hardBudget!.estimateInputTokens(request([{ type: "file", mimeType: "application/pdf", providerFileId: "file_p" }]))).not.toThrow();
  });
});

describe("AnthropicFiles", () => {
  it("uploads multipart with the filename and content type and returns the typed file", async () => {
    const { provider, calls } = harness(() => json(FILE));
    const file = await createAnthropicFiles(provider).upload({ data: new Uint8Array([1, 2, 3]), filename: "doc.pdf", mimeType: "application/pdf" });
    expect(file).toEqual({ id: "file_011CNha8", filename: "doc.pdf", mimeType: "application/pdf", sizeBytes: 12, createdAt: "2025-01-01T00:00:00Z", downloadable: false, expiresAt: null });
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/files");
    expect(calls[0]!.init.method).toBe("POST");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("key-1");
    expect(headers["content-type"]).toBeUndefined();
    expect(headers["anthropic-beta"]).toBeUndefined();
    const sent = (calls[0]!.init.body as FormData).get("file") as File;
    expect(sent.name).toBe("doc.pdf");
    expect(sent.type).toBe("application/pdf");
    expect(new Uint8Array(await sent.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("uploads from a stream", async () => {
    const { provider, calls } = harness(() => json(FILE));
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([7])); c.enqueue(new Uint8Array([8])); c.close(); } });
    await createAnthropicFiles(provider).upload({ stream, filename: "a.txt", mimeType: "text/plain" });
    const sent = (calls[0]!.init.body as FormData).get("file") as File;
    expect(new Uint8Array(await sent.arrayBuffer())).toEqual(new Uint8Array([7, 8]));
  });

  it("lists, gets and deletes at the documented paths", async () => {
    const { provider, calls } = harness((call) =>
      call.init.method === "DELETE" ? json({ id: "file_011CNha8", type: "file_deleted" }) :
        call.url.includes("?") || call.url.endsWith("/v1/files") ? json({ data: [FILE], next_page: "page_2" }) : json(FILE));
    const files = createAnthropicFiles(provider);
    const page = await files.list({ limit: 5, page: "page_1" });
    expect(page.files.map((f) => f.id)).toEqual(["file_011CNha8"]);
    expect(page.nextPage).toBe("page_2");
    await files.get("file_011CNha8");
    await files.delete("file_011CNha8");
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "GET https://api.anthropic.com/v1/files?limit=5&page=page_1",
      "GET https://api.anthropic.com/v1/files/file_011CNha8",
      "DELETE https://api.anthropic.com/v1/files/file_011CNha8"
    ]);
  });

  it("drops the files beta value from the headers", async () => {
    const { provider, calls } = harness(() => json(FILE), { betas: ["files-api-2025-04-14", "other-beta"] });
    await createAnthropicFiles(provider).get("file_1");
    expect((calls[0]!.init.headers as Record<string, string>)["anthropic-beta"]).toBe("other-beta");
  });

  it("refuses to download a file that is not downloadable before requesting its content", async () => {
    const { provider, calls } = harness(() => json(FILE));
    await expect(createAnthropicFiles(provider).download("file_011CNha8")).rejects.toMatchObject({ name: "AnthropicFilesError", status: 0 });
    expect(calls.map((c) => c.url)).toEqual(["https://api.anthropic.com/v1/files/file_011CNha8"]);
  });

  it("downloads a downloadable file", async () => {
    const { provider, calls } = harness((call) => call.url.endsWith("/content") ? new Response(new Uint8Array([9, 9]), { headers: { "content-type": "image/png" } }) : json({ ...FILE, downloadable: true }));
    const got = await createAnthropicFiles(provider).download("file_011CNha8");
    expect(got).toEqual({ data: new Uint8Array([9, 9]), contentType: "image/png" });
    expect(calls[1]!.url).toBe("https://api.anthropic.com/v1/files/file_011CNha8/content");
  });

  it("retries once with the rotated token after a 401", async () => {
    let token = "old";
    const { provider, calls } = harness((_call, i) => i === 0 ? json({ error: { type: "authentication_error", message: "bad key old" } }, 401) : json(FILE), {
      token: () => token,
      onUnauthorized: () => { token = "new"; }
    });
    await createAnthropicFiles(provider).upload({ data: new Uint8Array([1]), filename: "a.pdf" });
    expect(calls).toHaveLength(2);
    expect((calls[0]!.init.headers as Record<string, string>)["x-api-key"]).toBe("old");
    expect((calls[1]!.init.headers as Record<string, string>)["x-api-key"]).toBe("new");
    expect(((calls[1]!.init.body as FormData).get("file") as File).size).toBe(1);
  });

  it("throws a typed error with the status and API error type and no response text", async () => {
    const { provider } = harness(() => json({ error: { type: "not_found_error", message: "secret detail sk-123" } }, 404));
    const error = await createAnthropicFiles(provider).get("file_x").catch((e: unknown) => e) as AnthropicFilesError;
    expect(error).toBeInstanceOf(AnthropicFilesError);
    expect(error.status).toBe(404);
    expect(error.errorType).toBe("not_found_error");
    expect(error.message).toBe("Model provider anthropic Files API get failed: 404 not_found_error");
    expect(error.message).not.toContain("secret");
  });

  it("rejects ids that could change the path, and refuses a Vertex provider", async () => {
    const { provider } = harness(() => json(FILE));
    await expect(createAnthropicFiles(provider).get("../v1/messages")).rejects.toThrow(TypeError);
    const vertex = createVertexAnthropicProvider({ project: "p", location: "global", model: "claude-test", tokenSource: async () => "t" });
    expect(() => createAnthropicFiles(vertex)).toThrow(ProviderFileReferenceError);
  });
});
