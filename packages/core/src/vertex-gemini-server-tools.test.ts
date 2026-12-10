import { describe, expect, it } from "vitest";
import { createVertexGeminiStreamingProvider, type VertexGeminiStreamingProviderOptions } from "./vertex-gemini-stream.js";
import type { JsonObject, ModelRequest, ModelStreamEvent } from "./types.js";

function request(tools: ModelRequest["tools"] = []): ModelRequest {
  return { agent: { id: "writer", name: "Writer", model: "vertex:gemini-3.5-flash", instructions: "Answer." },
    messages: [{ role: "user", content: "What is new today?" }],
    tools, toolChoice: "none", modalities: ["text"], reasoningEffort: "", maxOutputTokens: 2048 };
}

const textChunk = (text: string): JsonObject => ({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] });

function fixture(options: { serverTools?: unknown; chunks?: JsonObject[]; merged?: JsonObject } = {}) {
  const bodies: JsonObject[] = [];
  const urls: string[] = [];
  const chunks = options.chunks ?? [{ ...textChunk("Hello"), usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 } }];
  const merged = options.merged ?? { candidates: [{ content: { role: "model", parts: [{ text: "Hello" }] }, finishReason: "STOP" }] };
  const provider = createVertexGeminiStreamingProvider({ project: "fixture-project", location: "global", model: "gemini-3.5-flash",
    tokenSource: async () => "synthetic-token",
    ...(options.serverTools !== undefined ? { serverTools: options.serverTools } : {}),
    fetch: (async (url, init) => {
      urls.push(String(url)); bodies.push(JSON.parse(String(init?.body)) as JsonObject);
      return String(url).includes(":streamGenerateContent")
        ? new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
        : Response.json(merged);
    }) as typeof fetch } as unknown as VertexGeminiStreamingProviderOptions);
  return { provider, bodies, urls };
}

async function drain(provider: ReturnType<typeof fixture>["provider"], req: ModelRequest = request()) {
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.stream!(req)) events.push(event);
  return events;
}

const ALL = { googleSearch: true, urlContext: true, codeExecution: true };
const ALL_WIRE = [{ googleSearch: {} }, { urlContext: {} }, { codeExecution: {} }];
const LOOKUP = { name: "lookup", description: "Look it up.", inputSchema: { type: "object", properties: {} } };

describe("Vertex native Gemini server tools", () => {
  it("sends googleSearch, urlContext and codeExecution as separate tools entries after functionDeclarations", async () => {
    const { provider, bodies, urls } = fixture({ serverTools: ALL });
    await provider.generate(request([LOOKUP]));
    await drain(provider, request([LOOKUP]));
    expect(urls[0]).toContain(":generateContent");
    expect(urls[1]).toContain(":streamGenerateContent");
    for (const body of bodies) {
      const tools = body.tools as JsonObject[];
      expect(tools).toHaveLength(4);
      expect(Object.keys(tools[0]!)).toEqual(["functionDeclarations"]);
      expect(tools.slice(1)).toEqual(ALL_WIRE);
    }
  });

  it("sends the server tools entries when the request declares no function tools, and false switches send nothing", async () => {
    const { provider, bodies } = fixture({ serverTools: { googleSearch: true, codeExecution: false } });
    await provider.generate(request());
    expect(bodies[0]!.tools).toEqual([{ googleSearch: {} }]);
    expect(bodies[0]).not.toHaveProperty("toolConfig");
  });

  const grounded: JsonObject[] = [
    { candidates: [{ content: { role: "model", parts: [{ text: "A " }] }, groundingMetadata: {
      webSearchQueries: ["omega news", "omega release"],
      searchEntryPoint: { renderedContent: "<div>search chips</div>" },
      groundingChunks: [{ web: { uri: "https://example.com/1", title: "One", domain: "example.com" } }, { retrievedContext: { uri: "x" } }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "B" }] }, groundingMetadata: {
      webSearchQueries: ["omega news"],
      groundingChunks: [{ web: { uri: "https://example.com/1", title: "One", domain: "example.com" } },
        { maps: { uri: "https://example.com/map", title: "Map" } },
        { web: { uri: "https://example.com/2" } }] } }] },
    { candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", groundingMetadata: {
      groundingChunks: [{ web: { uri: "https://example.com/2" } }] } }] }
  ];

  it("groundingChunks become metadata.citations as {url, title}, deduped across stream chunks", async () => {
    const { provider } = fixture({ serverTools: { googleSearch: true }, chunks: grounded });
    const events = await drain(provider);
    const metadata = events.at(-1)?.response?.metadata;
    expect(metadata?.citations).toEqual([
      { url: "https://example.com/1", title: "One" },
      { url: "https://example.com/2", title: null }
    ]);
  });

  it("webSearchQueries reach metadata and the query count reaches serverToolUse", async () => {
    const { provider } = fixture({ serverTools: { googleSearch: true }, chunks: grounded });
    const events = await drain(provider);
    const metadata = events.at(-1)?.response?.metadata;
    expect(metadata?.webSearchQueries).toEqual(["omega news", "omega release"]);
    expect(metadata?.serverToolUse).toEqual({ googleSearchQueries: 2 });
    expect(JSON.stringify(metadata)).not.toContain("searchEntryPoint");
    expect(JSON.stringify(metadata)).not.toContain("search chips");
  });

  it("generate() reports the same grounding metadata as stream()", async () => {
    const merged: JsonObject = { candidates: [{ content: { role: "model", parts: [
      { text: "Computing. " }, { executableCode: { language: "PYTHON", code: "print(6*7)" } },
      { codeExecutionResult: { outcome: "OUTCOME_OK", output: "42" } }, { text: "It is 42." }] }, finishReason: "STOP",
      groundingMetadata: { webSearchQueries: ["q"], groundingChunks: [{ web: { uri: "https://example.com/g1", title: "G" } }] },
      urlContextMetadata: { urlMetadata: [{ retrievedUrl: "https://example.com/u", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" }] } }] };
    const chunks: JsonObject[] = [
      { candidates: [{ content: { role: "model", parts: [{ text: "Computing. " }, { executableCode: { language: "PYTHON", code: "print(6*7)" } }] },
        groundingMetadata: { webSearchQueries: ["q"], groundingChunks: [{ web: { uri: "https://example.com/g1", title: "G" } }] } }] },
      { candidates: [{ content: { role: "model", parts: [{ codeExecutionResult: { outcome: "OUTCOME_OK", output: "42" } }, { text: "It is 42." }] }, finishReason: "STOP",
        urlContextMetadata: { urlMetadata: [{ retrievedUrl: "https://example.com/u", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" }] } }] }
    ];
    const { provider } = fixture({ serverTools: ALL, chunks, merged });
    const generated = await provider.generate(request());
    const streamed = (await drain(provider)).at(-1)?.response;
    expect(generated.metadata?.citations).toEqual([{ url: "https://example.com/g1", title: "G" }]);
    expect(generated.metadata?.webSearchQueries).toEqual(["q"]);
    expect(streamed?.metadata).toEqual(generated.metadata);
  });

  const code: JsonObject[] = [
    { candidates: [{ content: { role: "model", parts: [{ text: "Computing. " }, { executableCode: { language: "PYTHON", code: "print(6*7)" } }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ codeExecutionResult: { outcome: "OUTCOME_OK", output: "SANDBOX_OUTPUT_42" } }, { text: "It is 42." }] }, finishReason: "STOP" }] }
  ];

  it("executableCode and codeExecutionResult parts stay out of content and deltas and count in serverToolUse.codeExecutionCalls", async () => {
    const { provider } = fixture({ serverTools: { codeExecution: true }, chunks: code });
    const events = await drain(provider);
    const response = events.at(-1)?.response;
    expect(response?.content).toBe("Computing. It is 42.");
    expect(response?.metadata?.serverToolUse).toEqual({ codeExecutionCalls: 1 });
    expect(JSON.stringify(response)).not.toContain("print(6*7)");
    expect(JSON.stringify(response)).not.toContain("SANDBOX_OUTPUT_42");
    const deltas = events.filter((event) => event.kind === "model.stream.delta");
    expect(deltas.map((event) => event.content)).toEqual(["Computing. ", "It is 42."]);
    for (const event of deltas) {
      expect(JSON.stringify(event)).not.toContain("print(6*7)");
      expect(JSON.stringify(event)).not.toContain("SANDBOX_OUTPUT_42");
    }
  });

  it("urlContextMetadata.urlMetadata maps to metadata.urlContext as {url, status}", async () => {
    const chunks: JsonObject[] = [{ candidates: [{ content: { role: "model", parts: [{ text: "Read." }] }, finishReason: "STOP",
      urlContextMetadata: { urlMetadata: [
        { retrievedUrl: "https://example.com/a", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" },
        { retrievedUrl: "https://example.com/a", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" },
        { retrievedUrl: "https://example.com/b" }] } }] }];
    const { provider } = fixture({ serverTools: { urlContext: true }, chunks });
    const events = await drain(provider);
    expect(events.at(-1)?.response?.metadata?.urlContext).toEqual([
      { url: "https://example.com/a", status: "URL_RETRIEVAL_STATUS_SUCCESS" },
      { url: "https://example.com/b", status: null }
    ]);
  });

  it("an unknown serverTools key or a value other than true or false throws a TypeError at construction", () => {
    const shape = "createVertexGeminiStreamingProvider: serverTools takes only googleSearch, urlContext and codeExecution.";
    const cases: Array<[unknown, string]> = [
      [{ googleMaps: true }, shape],
      [{ googleSearch: "yes" }, "createVertexGeminiStreamingProvider: serverTools.googleSearch must be true or false."],
      [[], shape],
      [null, shape]
    ];
    for (const [bad, message] of cases) {
      let error: unknown;
      try { fixture({ serverTools: bad }); } catch (caught) { error = caught; }
      expect(error, JSON.stringify(bad)).toBeInstanceOf(TypeError);
      expect((error as TypeError).message).toBe(message);
      expect((error as TypeError).message).not.toContain("googleMaps");
      expect((error as TypeError).message).not.toContain("yes");
    }
  });

  it("serverTools reads own fields only: a switch on Object.prototype is not read", async () => {
    Object.defineProperty(Object.prototype, "googleSearch", { value: true, configurable: true, writable: true });
    try {
      const own = fixture({ serverTools: { urlContext: true } });
      await own.provider.generate(request());
      expect(own.bodies[0]!.tools).toEqual([{ urlContext: {} }]);
      const empty = fixture({ serverTools: {} });
      await empty.provider.generate(request());
      expect(empty.bodies[0]).not.toHaveProperty("tools");
    } finally {
      delete (Object.prototype as Record<string, unknown>)["googleSearch"];
    }
  });

  it("a hard spend budget refuses serverTools, whose search fee and fetched content no estimate covers", async () => {
    const { provider } = fixture({ serverTools: { googleSearch: true } });
    expect(() => provider.hardBudget!.estimateInputTokens(request())).toThrow(/^Hard budgets cannot price Vertex Gemini's server tools, since .*: turn off serverTools or remove the hard spend budget\.$/);
    let message = "";
    try { provider.hardBudget!.estimateInputTokens(request()); } catch (error) { message = (error as Error).message; }
    expect(message).not.toContain(provider.id);
    const plain = fixture();
    expect(plain.provider.hardBudget!.estimateInputTokens(request())).toBeGreaterThan(0);
    const response = await plain.provider.generate(request());
    expect(plain.bodies[0]).not.toHaveProperty("tools");
    expect(response).not.toHaveProperty("metadata");
  });

  it("grounding, URL context and code execution fields on Object.prototype are not read from a Gemini response", async () => {
    const injected: Record<string, unknown> = {
      executableCode: { language: "PYTHON", code: "inherited" },
      groundingMetadata: { webSearchQueries: ["inherited query"], groundingChunks: [{ web: { uri: "https://example.com/inherited" } }] },
      urlContextMetadata: { urlMetadata: [{ retrievedUrl: "https://example.com/inherited-url" }] }
    };
    for (const [key, value] of Object.entries(injected)) {
      Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
    }
    let events: ModelStreamEvent[] = [];
    try {
      const { provider } = fixture({ serverTools: ALL, chunks: [textChunk("Plain answer.")] });
      events = await drain(provider);
    } finally {
      for (const key of Object.keys(injected)) {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    const response = events.at(-1)?.response;
    expect(response?.content).toBe("Plain answer.");
    expect(response).not.toHaveProperty("metadata");
  });
});
