import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";
import { createOmega } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink, toOpenTelemetryGenAIExport } from "./tracing.js";

// Loaded in beforeEach so a missing module fails every test by name instead of failing collection.
let mod: typeof import("./mistral-embedder.js");
beforeEach(async () => { mod = await import("./mistral-embedder.js"); });

const KEY = "test-key-value";
const DIMS = 4;

interface Call { url: string; method: string | undefined; headers: Record<string, string>; body: Record<string, unknown> }
type Reply = { status?: number; json?: unknown; text?: string };

/** A fake fetch that records every request; `reply` answers it (default: one OpenAI-shaped vector of `DIMS` per input). */
function recorder(reply?: (body: Record<string, unknown>, index: number) => Reply) {
  const calls: Call[] = [];
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(input), method: init?.method, headers: { ...(init?.headers as Record<string, string>) }, body });
    const answer = reply?.(body, calls.length - 1) ?? {};
    const inputs = body.input as string[];
    const json = answer.json ?? { data: inputs.map((text, index) => ({ index, embedding: vectorOf(text) })) };
    return new Response(answer.text ?? JSON.stringify(json), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { send, calls };
}

function vectorOf(text: string): number[] {
  return [text.length, 1, 0, 0];
}

const make = (options: Record<string, unknown> = {}) => mod.createMistralEmbedder({ apiKey: KEY, model: "mistral-test-model", dimensions: DIMS, ...options } as never);

describe("mistral embedder", () => {
  it("mistral posts model, input and output_dtype float to <baseUrl>/embeddings with a bearer key", async () => {
    const { send, calls } = recorder();
    const embedder = make({ fetch: send, model: "mistral-embed", dimensions: 1024 });
    await embedder.embedBatch(["dog", "puppies"], "document");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://api.mistral.ai/v1/embeddings");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.body).toEqual({ model: "mistral-embed", input: ["dog", "puppies"], output_dtype: "float" });
    expect(embedder.id).toBe("mistral-embedder:mistral-embed@1024");
    expect(mod.MISTRAL_EMBEDDING_DEFAULT_MODEL).toBe("mistral-embed");
    expect(mod.MISTRAL_EMBEDDING_DEFAULT_BASE_URL).toBe("https://api.mistral.ai/v1");
    expect(mod.mistralEmbeddingDimensions("mistral-embed")).toBe(1024);
    expect(mod.mistralEmbeddingDimensions("constructor")).toBeUndefined();
    expect(() => mod.createMistralEmbedder({ apiKey: KEY, model: "unlisted-model" })).toThrow(RangeError);
  });

  it("mistral sends output_dimension for codestral-embed and refuses it for mistral-embed", async () => {
    const vectors = (size: number) => (body: Record<string, unknown>) => ({ json: { data: (body.input as string[]).map((_, index) => ({ index, embedding: new Array<number>(size).fill(0.5) })) } });
    const dflt = recorder(vectors(1536));
    await mod.createMistralEmbedder({ apiKey: KEY, model: "codestral-embed", fetch: dflt.send }).embed("a");
    expect(dflt.calls[0]!.body).not.toHaveProperty("output_dimension");
    const smaller = recorder(vectors(256));
    const embedder = mod.createMistralEmbedder({ apiKey: KEY, model: "codestral-embed", dimensions: 256, fetch: smaller.send });
    await embedder.embed("a");
    expect(smaller.calls[0]!.body).toEqual({ model: "codestral-embed", input: ["a"], output_dtype: "float", output_dimension: 256 });
    expect(embedder.id).toBe("mistral-embedder:codestral-embed@256");
    const unsent = recorder(vectors(256));
    await mod.createMistralEmbedder({ apiKey: KEY, model: "codestral-embed", dimensions: 256, sendDimensions: false, fetch: unsent.send }).embed("a");
    expect(unsent.calls[0]!.body).not.toHaveProperty("output_dimension");
    expect(() => mod.createMistralEmbedder({ apiKey: KEY, model: "codestral-embed", dimensions: 3072 })).not.toThrow();
    expect(() => mod.createMistralEmbedder({ apiKey: KEY, model: "codestral-embed", dimensions: 3073 })).toThrow(RangeError);
    expect(() => mod.createMistralEmbedder({ apiKey: KEY, model: "mistral-embed", dimensions: 512 })).toThrow(RangeError);
    expect(() => mod.createMistralEmbedder({ apiKey: KEY, model: "mistral-embed", dimensions: 1024 })).not.toThrow();
    const unlisted = recorder();
    await make({ fetch: unlisted.send }).embed("a");
    expect(unlisted.calls[0]!.body).not.toHaveProperty("output_dimension");
  });

  it("mistral ignores the embedding side and keeps one cache entry per text", async () => {
    const { send, calls } = recorder();
    const embedder = make({ fetch: send });
    const asDocument = await embedder.embed("refund policy", "document");
    const asQuery = await embedder.embed("refund policy", "query");
    const unnamed = await embedder.embed("refund policy");
    expect(calls).toHaveLength(1);
    expect(asQuery).toEqual(asDocument);
    expect(unnamed).toEqual(asDocument);
    expect(calls[0]!.body).not.toHaveProperty("task");
    expect(calls[0]!.body).not.toHaveProperty("input_type");
  });

  it("mistral refuses a non-boolean sendDimensions with a must-be-true-or-false TypeError and no value", () => {
    for (const value of ["false-value", 1, null]) {
      expect(() => make({ sendDimensions: value }), String(value)).toThrow(new TypeError("createMistralEmbedder: sendDimensions must be true or false."));
    }
    expect(() => make({ sendDimensions: false })).not.toThrow();
    expect(() => make({ sendDimensions: true })).not.toThrow();
  });

  it("mistral records one GenAI embedding span with provider mistral_ai and the model", async () => {
    const { send } = recorder();
    const embedder = make({ fetch: send, timeoutMs: 0 });
    const trace = new InMemoryTraceSink();
    const host = scriptedModel({ id: "embedding-fixture", turns: [async () => { await embedder.embed("a"); return "done"; }] });
    const agent = { id: "embedder", name: "Embedder", model: host.id, instructions: "Run the fixture.", memory: { enabled: false } };
    await createOmega({ providers: [host], agents: [agent], defaultAgent: agent.id, trace, contextCapture: "off" }).run("Run the fixture.");
    const spans = toOpenTelemetryGenAIExport(trace.events).spans.filter((span) => span.attributes["gen_ai.operation.name"] === "embeddings");
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes).toMatchObject({ "gen_ai.provider.name": "mistral_ai", "gen_ai.request.model": "mistral-test-model" });
  });
});

describe("mistral embedder: shared behaviour", () => {
  it("splits into maxBatch requests, matches vectors by index, and refuses a maxBatch over the vendor cap", async () => {
    const reversed = recorder((body) => ({ json: { data: (body.input as string[]).map((text, index) => ({ index, embedding: vectorOf(text) })).reverse() } }));
    const texts = ["a", "bb", "ccc", "dddd", "eeeee"];
    const vectors = await make({ fetch: reversed.send, maxBatch: 2 }).embedBatch(texts);
    expect(reversed.calls.map((call) => (call.body.input as string[]).length)).toEqual([2, 2, 1]);
    expect(vectors).toEqual(texts.map(vectorOf));
    expect(() => make({ maxBatch: 512 + 1 })).toThrow(RangeError);
    expect(() => make({ maxBatch: 0 })).toThrow(RangeError);
    expect(() => make({ maxBatch: 1.5 })).toThrow(RangeError);
    expect(() => make({ maxBatch: 512 })).not.toThrow();
  });

  it("degrades a failed or short or wrong-length answer to lexical vectors and retries on the next call", async () => {
    const bad: Array<[string, Reply]> = [
      ["http 500", { status: 500, text: "boom" }],
      ["short", { json: { data: [{ index: 0, embedding: vectorOf("one") }] } }],
      ["wrong length", { json: { data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [1, 2] }] } }],
      ["bad index", { json: { data: [{ index: 0, embedding: vectorOf("one") }, { index: 7, embedding: vectorOf("two") }] } }],
      ["duplicate index", { json: { data: [{ index: 0, embedding: vectorOf("one") }, { index: 0, embedding: vectorOf("two") }] } }],
      ["non-finite", { json: { data: [{ index: 0, embedding: [1, 1, 0, null] }, { index: 1, embedding: vectorOf("two") }] } }],
      ["not json", { text: "<html>" }]
    ];
    for (const [label, answer] of bad) {
      let failing = true;
      const { send, calls } = recorder(() => (failing ? answer : {}));
      const reasons: string[] = [];
      const embedder = make({ fetch: send, onFallback: (reason: string) => reasons.push(reason) });
      const first = await embedder.embedMany(["one", "two"]);
      expect(first.map((entry) => entry.degraded), label).toEqual([true, true]);
      expect(first[0]!.vector, label).toEqual(lexicalFallbackEmbed("one", DIMS));
      expect(reasons, label).toHaveLength(1);
      failing = false;
      const second = await embedder.embedMany(["one", "two"]);
      expect(second.map((entry) => entry.degraded), label).toEqual([undefined, undefined]);
      expect(second[0]!.vector, label).toEqual(vectorOf("one"));
      expect(calls, label).toHaveLength(2);
    }
  });

  it("errors and fallback reasons carry an HTTP status only, not the body, texts or key", async () => {
    const secretText = "private customer sentence";
    const rejected = recorder(() => ({ status: 401, text: `bad key ${KEY} for ${secretText} detail` }));
    const reasons: string[] = [];
    await make({ fetch: rejected.send, onFallback: (reason: string) => reasons.push(reason) }).embed(secretText);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("401");
    for (const leak of [KEY, secretText, "bad key", "detail"]) expect(reasons[0]).not.toContain(leak);
    const failing = (async () => { throw new Error(`connect failed to http://internal.example/?token=${KEY} with ${secretText}`); }) as unknown as typeof fetch;
    const network: string[] = [];
    await make({ fetch: failing, onFallback: (reason: string) => network.push(reason) }).embed(secretText);
    expect(network).toHaveLength(1);
    for (const leak of [KEY, secretText, "internal.example"]) expect(network[0]).not.toContain(leak);
    for (const build of [() => make({ apiKey: "  " }), () => make({ apiKey: undefined }), () => make({ model: "" }), () => make({ dimensions: 0 }), () => make({ timeoutMs: Number.NaN }), () => make({ sendDimensions: "false" }), () => make({ fetch: "nope" })]) {
      expect(build).toThrow();
      try { build(); } catch (error) { expect(String((error as Error).message)).not.toContain(KEY); }
    }
  });

  it("refuses a baseUrl with a query, fragment or credentials, and a non-https URL except loopback", async () => {
    const refused = ["https://host.example/?a=1", "https://host.example/#x", "https://user:pw@host.example", "http://host.example", "ftp://host.example", "not a url", "https://" + "h".repeat(2100) + ".example", "   "];
    for (const baseUrl of refused) expect(() => make({ baseUrl }), baseUrl.slice(0, 40)).toThrow();
    expect(() => make({ baseUrl: 7 })).toThrow(TypeError);
    for (const baseUrl of ["https://host.example", "http://localhost:8080", "http://127.0.0.1:1", "http://[::1]:8080"]) expect(() => make({ baseUrl }), baseUrl).not.toThrow();
    const { send, calls } = recorder();
    await make({ fetch: send, baseUrl: "https://proxy.example/v1/" }).embed("a");
    expect(calls[0]!.url).toBe("https://proxy.example/v1/embeddings");
  });

  it("ignores options inherited from an Object.create base", async () => {
    const base = { apiKey: "inherited-key", model: "inherited-model", baseUrl: "https://inherited.invalid", dimensions: 9, maxBatch: 1, lateChunking: true, fetch: vi.fn() };
    const { send, calls } = recorder();
    const options = Object.assign(Object.create(base) as object, { apiKey: KEY, model: "own-model", dimensions: DIMS, fetch: send });
    const embedder = mod.createMistralEmbedder(options as never);
    expect(embedder.id).toBe(`mistral-embedder:own-model@${DIMS}`);
    await embedder.embedBatch(["a", "bb"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.mistral.ai/v1/embeddings");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.body).not.toHaveProperty("late_chunking");
    expect(() => mod.createMistralEmbedder(Object.create({ apiKey: KEY, model: "m", dimensions: DIMS }) as never)).toThrow();
  });

  it("keeps the key out of the returned object", async () => {
    const embedder = make();
    expect(JSON.stringify(embedder)).not.toContain(KEY);
    expect(inspect(embedder, { depth: 6, showHidden: true })).not.toContain(KEY);
    expect(Object.getOwnPropertyNames(embedder).sort()).toEqual(["dimensions", "embed", "embedBatch", "embedMany", "id"]);
  });
});
