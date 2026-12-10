import { describe, expect, it } from "vitest";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { countModelInputTokens } from "./model-token-count.js";
import type { ModelRequest } from "./types.js";

// Vertex Gemini: a named tool choice is sent as ANY limited to that function, and the provider counts input tokens
// with the :countTokens endpoint. Deterministic wire fixtures: a fake fetch, no network.

const sa = { client_email: "svc@proj.iam.gserviceaccount.com", private_key: "unused-with-tokenSource", token_uri: "https://oauth2.test/token" };
const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "sys", model: "vertex:gemini-3.5-flash", tools: [] },
  messages: [{ role: "user", content: "hi" }],
  tools: [tool("read_file"), tool("write.file")],
  modalities: ["text"],
  ...extra
} as ModelRequest);

interface Call { url: string; method: string; body: Record<string, any> | undefined }

function build(answer: (url: string) => Response = () => Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })) {
  const calls: Call[] = [];
  let tokens = 0;
  const provider = createVertexGeminiStreamingProvider({
    serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash",
    tokenSource: async () => { tokens += 1; return "tok"; },
    fetch: (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
      return answer(String(url));
    }) as typeof fetch
  });
  return { provider, calls, tokens: () => tokens };
}

describe("Vertex Gemini named tool choice", () => {
  it("sends mode ANY with allowedFunctionNames for a named choice", async () => {
    const { provider, calls } = build();
    await provider.generate(request({ toolChoice: { name: "read_file" } } as never));
    expect(calls[0]?.body?.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["read_file"] } });
  });

  it("sends the Gemini-legal name of a tool whose name needs sanitizing", async () => {
    const { provider, calls } = build();
    await provider.generate(request({ toolChoice: { name: "write.file" } } as never));
    const declared = calls[0]?.body?.tools?.[0]?.functionDeclarations?.map((entry: { name: string }) => entry.name);
    const allowed = calls[0]?.body?.toolConfig?.functionCallingConfig?.allowedFunctionNames;
    expect(allowed).toHaveLength(1);
    expect(declared).toContain(allowed[0]);
  });

  it("sends the same choice on stream", async () => {
    const { provider, calls } = build(() => new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\r\n\r\n`, { status: 200, headers: { "content-type": "text/event-stream" } }));
    for await (const _event of provider.stream!(request({ toolChoice: { name: "read_file" } } as never))) void _event;
    expect(calls[0]?.body?.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["read_file"] } });
  });

  it("refuses a name that is not among the request tools, before any token or request", async () => {
    const { provider, calls, tokens } = build();
    await expect(provider.generate(request({ toolChoice: { name: "missing" } } as never))).rejects.toThrow(/names tool "missing" which is not declared/);
    expect(calls).toHaveLength(0);
    expect(tokens()).toBe(0);
  });

  it.each([["auto", "AUTO"], ["none", "NONE"], ["required", "ANY"]] as const)("keeps toolChoice %s as mode %s with no allowed names", async (toolChoice, mode) => {
    const { provider, calls } = build();
    await provider.generate(request({ toolChoice }));
    expect(calls[0]?.body?.toolConfig).toEqual({ functionCallingConfig: { mode } });
  });
});

describe("Vertex Gemini countTokens", () => {
  const counted = () => build((url) => url.endsWith(":countTokens") ? Response.json({ totalTokens: 42, totalBillableCharacters: 100 }) : Response.json({}));

  it("POSTs to :countTokens and returns the input tokens, with no generate call", async () => {
    const { provider, calls } = counted();
    const count = await countModelInputTokens(provider, request());
    expect(count).toEqual({ inputTokens: 42 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-3.5-flash:countTokens");
    expect(calls.some((call) => /generateContent|streamGenerateContent/.test(call.url))).toBe(false);
  });

  it("sends the contents, system instruction and tool declarations, and no generation or tool configuration", async () => {
    const { provider, calls } = counted();
    await provider.countTokens!(request({ toolChoice: { name: "read_file" }, messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }] } as never));
    const body = calls[0]!.body!;
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);
    expect(body.systemInstruction).toBeDefined();
    expect(body.tools?.[0]?.functionDeclarations).toHaveLength(2);
    expect(body.toolConfig).toBeUndefined();
    expect(body.generationConfig).toBeUndefined();
  });

  it("resolves the access token once per count", async () => {
    const { provider, tokens } = counted();
    await provider.countTokens!(request());
    expect(tokens()).toBe(1);
  });

  it("throws a typed HTTP error for a non-2xx answer without echoing the request", async () => {
    const { provider } = build(() => new Response(JSON.stringify({ error: { code: 400, message: "bad" } }), { status: 400 }));
    const error = await provider.countTokens!(request()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as { status?: number }).status).toBe(400);
    expect((error as Error).message).not.toContain("\"hi\"");
  });

  it("throws when the answer has no totalTokens", async () => {
    const { provider } = build(() => Response.json({}));
    await expect(provider.countTokens!(request())).rejects.toThrow(/token count response had no totalTokens/);
  });
});
