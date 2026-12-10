import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";
import { createOmega } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink, toOpenTelemetryGenAIExport } from "./tracing.js";

// Loaded in beforeEach so a missing module fails every test by name instead of failing collection.
let mod: typeof import("./jina-embedder.js");
beforeEach(async () => { mod = await import("./jina-embedder.js"); });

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

const make = (options: Record<string, unknown> = {}) => mod.createJinaEmbedder({ apiKey: KEY, model: "jina-test-model", dimensions: DIMS, ...options } as never);

describe("jina embedder", () => {
  it("jina posts model, input, task and float embedding_type to <baseUrl>/embeddings with a bearer key", async () => {
    const { send, calls } = recorder();
    const embedder = make({ fetch: send, model: "jina-embeddings-v3", dimensions: 1024, baseUrl: "https://api.jina.ai/v1" });
    await embedder.embedBatch(["dog", "puppies"], "document").catch(() => undefined);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://api.jina.ai/v1/embeddings");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.body).toEqual({ model: "jina-embeddings-v3", input: ["dog", "puppies"], task: "retrieval.passage", embedding_type: "float" });
    expect(embedder.id).toBe("jina-embedder:jina-embeddings-v3@1024");
    expect(mod.JINA_EMBEDDING_DEFAULT_MODEL).toBe("jina-embeddings-v3");
    expect(mod.JINA_EMBEDDING_DEFAULT_BASE_URL).toBe("https://api.jina.ai/v1");
  });

  it("jina sends retrieval.passage for a document and retrieval.query for a query or unnamed side, and keys its cache by side", async () => {
    const { send, calls } = recorder();
    const embedder = make({ fetch: send });
    await embedder.embed("refund policy", "document");
    await embedder.embed("refund policy", "query");
    await embedder.embed("refund policy");
    expect(calls.map((call) => call.body.task)).toEqual(["retrieval.passage", "retrieval.query", "retrieval.query"]);
    const custom = recorder();
    const tuned = make({ fetch: custom.send, queryTask: "text-matching", documentTask: "separation" });
    await tuned.embed("x", "query");
    await tuned.embed("x", "document");
    expect(custom.calls.map((call) => call.body.task)).toEqual(["text-matching", "separation"]);
  });

  it("jina refuses an unknown task and a task the model does not take", () => {
    expect(() => make({ queryTask: "made-up" })).toThrow(RangeError);
    expect(() => make({ documentTask: 5 })).toThrow(RangeError);
    expect(() => make({ model: "jina-embeddings-v3", dimensions: undefined, queryTask: "code.query" })).toThrow(RangeError);
    expect(() => make({ model: "jina-embeddings-v4", dimensions: undefined, documentTask: "classification" })).toThrow(RangeError);
    expect(() => make({ model: "jina-embeddings-v2-base-en", dimensions: undefined, queryTask: "retrieval.query" })).toThrow(RangeError);
    expect(() => make({ model: "jina-embeddings-v4", dimensions: undefined, documentTask: "code.passage" })).not.toThrow();
    expect(() => make({ model: "jina-embeddings-v3", dimensions: undefined, queryTask: "classification" })).not.toThrow();
  });

  it("jina does not send late_chunking, even when lateChunking is true", async () => {
    const { send, calls } = recorder();
    await make({ fetch: send }).embed("a", "document");
    await make({ fetch: send, lateChunking: false }).embed("b", "document");
    await make({ fetch: send, lateChunking: true }).embedBatch(["c", "d"], "document");
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => !("late_chunking" in call.body))).toBe(true);
  });

  it("jina refuses a non-boolean sendDimensions with a must-be-true-or-false TypeError and no value", () => {
    for (const value of ["false-value", 1, null]) {
      expect(() => make({ sendDimensions: value }), String(value)).toThrow(new TypeError("createJinaEmbedder: sendDimensions must be true or false."));
    }
    expect(() => make({ sendDimensions: false })).not.toThrow();
    expect(() => make({ sendDimensions: true })).not.toThrow();
  });

  it("jina refuses a dimensions longer than the default of a known model", () => {
    expect(() => mod.createJinaEmbedder({ apiKey: KEY, model: "jina-embeddings-v3", dimensions: 2048 })).toThrow(RangeError);
    expect(() => mod.createJinaEmbedder({ apiKey: KEY, model: "jina-embeddings-v4", dimensions: 4096 })).toThrow(RangeError);
    expect(() => mod.createJinaEmbedder({ apiKey: KEY, model: "jina-embeddings-v3", dimensions: 1024 })).not.toThrow();
    expect(() => mod.createJinaEmbedder({ apiKey: KEY, model: "jina-embeddings-v4", dimensions: 2048 })).not.toThrow();
  });

  it("jina sends no task for an unlisted jina-embeddings-v2 model and treats it as symmetric", async () => {
    const v2 = recorder((body) => ({ json: { data: (body.input as string[]).map((_, index) => ({ index, embedding: new Array<number>(768).fill(0.5) })) } }));
    const embedder = mod.createJinaEmbedder({ apiKey: KEY, model: "jina-embeddings-v2-base-code", dimensions: 768, fetch: v2.send });
    await embedder.embed("a", "document");
    await embedder.embed("a", "query");
    expect(v2.calls).toHaveLength(1);
    expect(v2.calls[0]!.body).not.toHaveProperty("task");
    expect(() => mod.createJinaEmbedder({ apiKey: KEY, model: "jina-embeddings-v2-base-code", dimensions: 768, queryTask: "retrieval.query" })).toThrow(RangeError);
  });

  it("jina records one GenAI embedding span with provider jina and the model", async () => {
    const { send } = recorder();
    const embedder = make({ fetch: send, timeoutMs: 0 });
    const trace = new InMemoryTraceSink();
    const host = scriptedModel({ id: "embedding-fixture", turns: [async () => { await embedder.embed("a"); return "done"; }] });
    const agent = { id: "embedder", name: "Embedder", model: host.id, instructions: "Run the fixture.", memory: { enabled: false } };
    await createOmega({ providers: [host], agents: [agent], defaultAgent: agent.id, trace, contextCapture: "off" }).run("Run the fixture.");
    const spans = toOpenTelemetryGenAIExport(trace.events).spans.filter((span) => span.attributes["gen_ai.operation.name"] === "embeddings");
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes).toMatchObject({ "gen_ai.provider.name": "jina", "gen_ai.request.model": "jina-test-model" });
  });

  it("jina knows model lengths, sends dimensions only to change one, and needs dimensions for an unknown model", async () => {
    expect(mod.jinaEmbeddingDimensions("jina-embeddings-v3")).toBe(1024);
    expect(mod.jinaEmbeddingDimensions("jina-embeddings-v4")).toBe(2048);
    expect(mod.jinaEmbeddingDimensions("jina-embeddings-v2-base-en")).toBe(768);
    expect(mod.jinaEmbeddingDimensions("toString")).toBeUndefined();
    expect(() => mod.createJinaEmbedder({ apiKey: KEY, model: "unlisted-model" })).toThrow(RangeError);
    const known = recorder((body) => ({ json: { data: (body.input as string[]).map((_, index) => ({ index, embedding: new Array<number>(1024).fill(0.5) })) } }));
    await mod.createJinaEmbedder({ apiKey: KEY, fetch: known.send }).embed("a");
    expect(known.calls[0]!.body).not.toHaveProperty("dimensions");
    const shorter = recorder((body) => ({ json: { data: (body.input as string[]).map((_, index) => ({ index, embedding: new Array<number>(256).fill(0.5) })) } }));
    await mod.createJinaEmbedder({ apiKey: KEY, dimensions: 256, fetch: shorter.send }).embed("a");
    expect(shorter.calls[0]!.body.dimensions).toBe(256);
    const unsent = recorder((body) => ({ json: { data: (body.input as string[]).map((_, index) => ({ index, embedding: new Array<number>(256).fill(0.5) })) } }));
    await mod.createJinaEmbedder({ apiKey: KEY, dimensions: 256, sendDimensions: false, fetch: unsent.send }).embed("a");
    expect(unsent.calls[0]!.body).not.toHaveProperty("dimensions");
    const unlisted = recorder();
    await make({ fetch: unlisted.send }).embed("a");
    expect(unlisted.calls[0]!.body).not.toHaveProperty("dimensions");
    expect(() => mod.createJinaEmbedder({ apiKey: KEY, model: "jina-embeddings-v2-base-en", dimensions: 256 })).toThrow(RangeError);
    const v2 = recorder((body) => ({ json: { data: (body.input as string[]).map((_, index) => ({ index, embedding: new Array<number>(768).fill(0.5) })) } }));
    const symmetric = mod.createJinaEmbedder({ apiKey: KEY, model: "jina-embeddings-v2-base-en", fetch: v2.send });
    await symmetric.embed("a", "document");
    await symmetric.embed("a", "query");
    expect(v2.calls).toHaveLength(1);
    expect(v2.calls[0]!.body).not.toHaveProperty("task");
  });
});

describe("jina embedder: shared behaviour", () => {
  it("splits into maxBatch requests, matches vectors by index, and refuses a maxBatch over the vendor cap", async () => {
    const reversed = recorder((body) => ({ json: { data: (body.input as string[]).map((text, index) => ({ index, embedding: vectorOf(text) })).reverse() } }));
    const texts = ["a", "bb", "ccc", "dddd", "eeeee"];
    const vectors = await make({ fetch: reversed.send, maxBatch: 2 }).embedBatch(texts);
    expect(reversed.calls.map((call) => (call.body.input as string[]).length)).toEqual([2, 2, 1]);
    expect(vectors).toEqual(texts.map(vectorOf));
    expect(() => make({ maxBatch: 2048 + 1 })).toThrow(RangeError);
    expect(() => make({ maxBatch: 0 })).toThrow(RangeError);
    expect(() => make({ maxBatch: 1.5 })).toThrow(RangeError);
    expect(() => make({ maxBatch: 2048 })).not.toThrow();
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
    const embedder = mod.createJinaEmbedder(options as never);
    expect(embedder.id).toBe(`jina-embedder:own-model@${DIMS}`);
    await embedder.embedBatch(["a", "bb"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.jina.ai/v1/embeddings");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.body).not.toHaveProperty("late_chunking");
    expect(() => mod.createJinaEmbedder(Object.create({ apiKey: KEY, model: "m", dimensions: DIMS }) as never)).toThrow();
  });

  it("keeps the key out of the returned object", async () => {
    const embedder = make();
    expect(JSON.stringify(embedder)).not.toContain(KEY);
    expect(inspect(embedder, { depth: 6, showHidden: true })).not.toContain(KEY);
    expect(Object.getOwnPropertyNames(embedder).sort()).toEqual(["dimensions", "embed", "embedBatch", "embedMany", "id"]);
  });
});
