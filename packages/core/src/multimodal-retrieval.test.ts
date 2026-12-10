import { describe, expect, it, vi } from "vitest";
import { RESPONSES_IMAGE_TOKEN_CEILING } from "./image-token-bound.js";
import { ownField } from "./own-fields.js";
import type { ContentPart, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { InMemoryVectorStore } from "./vector-store.js";
import type {
  MultimodalEmbedder,
  MultimodalImage,
  MultimodalIndex,
  MultimodalQueryEngine,
  MultimodalQueryEngineOptions,
  VertexMultimodalEmbedderOptions
} from "./multimodal-retrieval.js";

type Module = {
  createMultimodalIndex: (options: { embedder: MultimodalEmbedder; textStore?: InMemoryVectorStore }) => MultimodalIndex;
  createMultimodalQueryEngine: (options: MultimodalQueryEngineOptions) => MultimodalQueryEngine;
  createVertexMultimodalEmbedder: (options: VertexMultimodalEmbedderOptions) => MultimodalEmbedder;
  MultimodalRetrievalError: new (code: string) => Error & { code: string };
};

// Keep RED failures in named tests, rather than failing test collection on the missing module.
async function load(name: keyof Module): Promise<unknown> {
  const modulePath = "./multimodal-retrieval.js";
  const loaded: unknown = await import(modulePath).catch(() => undefined);
  const factory = loaded === undefined ? undefined : ownField(loaded, name);
  expect(typeof factory, `${name} must be exported`).toBe("function");
  return factory;
}
async function createIndex(options: { embedder: MultimodalEmbedder; textStore?: InMemoryVectorStore }): Promise<MultimodalIndex> {
  return (await load("createMultimodalIndex") as Module["createMultimodalIndex"])(options);
}
async function createEngine(options: MultimodalQueryEngineOptions): Promise<MultimodalQueryEngine> {
  return (await load("createMultimodalQueryEngine") as Module["createMultimodalQueryEngine"])(options);
}
async function createVertex(options: VertexMultimodalEmbedderOptions): Promise<MultimodalEmbedder> {
  return (await load("createVertexMultimodalEmbedder") as Module["createVertexMultimodalEmbedder"])(options);
}

const VECTORS: Record<string, number[]> = { "red apple": [1, 0, 0], "blue car": [0, 1, 0] };
const IMAGE_VECTORS: Record<number, number[]> = { 1: [1, 0, 0], 2: [0, 1, 0], 3: [0.9, 0.1, 0] };
const textVector = (text: string): number[] => VECTORS[text] ?? [0, 0, 1];
const png = (first: number, ...rest: number[]): MultimodalImage => ({ bytes: Uint8Array.from([first, ...rest]), mediaType: "image/png" });

/** A stand-in embedder on three axes: text by its string, an image by its first byte. */
function standIn(): MultimodalEmbedder {
  const embedTexts = async (texts: readonly string[]): Promise<number[][]> => texts.map(textVector);
  return {
    id: "stand-in",
    dimensions: 3,
    embedTexts,
    embedBatch: embedTexts,
    embedImages: async (images) => images.map((image) => IMAGE_VECTORS[image.bytes[0]!] ?? [0, 0, 1])
  };
}

async function populated() {
  const embedder = standIn();
  const textStore = new InMemoryVectorStore({ embedder });
  await textStore.addDocuments([
    { id: "apple-note", pageContent: "red apple", metadata: {} },
    { id: "car-note", pageContent: "blue car", metadata: {} },
    { id: "pear-note", pageContent: "green pear", metadata: {} }
  ]);
  const index = await createIndex({ embedder, textStore });
  await index.addImages([
    { id: "img-apple", ...png(1), metadata: { subject: "apple" } },
    { id: "img-car", ...png(2), metadata: { subject: "car" } },
    { id: "img-near-apple", ...png(3), metadata: { subject: "apple-ish" } }
  ]);
  return { embedder, textStore, index };
}

/** A scripted provider that records its requests. */
function scripted(options: { supports?: ModelProvider["supports"]; reply?: ModelResponse | Error } = {}) {
  const requests: ModelRequest[] = [];
  const generate = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
    requests.push(request);
    const reply = options.reply ?? { content: "It is [image 1].", usage: { inputTokens: 7, outputTokens: 3 } };
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const provider: ModelProvider = { id: "scripted-vision", supports: options.supports ?? ["text", "image"], generate };
  return { provider, requests, generate };
}
const partsOf = (request: ModelRequest): ContentPart[] => {
  const content = request.messages[0]!.content;
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
};

// Recorded from the Vertex multimodal embeddings API wire spec (multimodalembedding@001).
const VERTEX_MULTIMODAL_IMAGE_REQUEST = {
  instances: [{ image: { bytesBase64Encoded: "iVBORw==", mimeType: "image/png" } }],
  parameters: { dimension: 128 }
};
const VERTEX_MULTIMODAL_IMAGE_RESPONSE = {
  predictions: [{ imageEmbedding: Array.from({ length: 128 }, (_, i) => (i + 1) / 128) }],
  deployedModelId: "fixture"
};
const PNG_HEADER = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

function vertexFixture(respond: (body: unknown, call: number) => Response | Promise<Response>) {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
  const fetchSpy = vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body: unknown = JSON.parse(String(init?.body));
    calls.push({ url: String(input), body, headers: init?.headers as Record<string, string> });
    return respond(body, calls.length);
  });
  return { fetchSpy, calls, options: { getToken: () => "token", project: "proj", dimensions: 128 as const, fetch: fetchSpy as unknown as typeof fetch } };
}
const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("createMultimodalIndex", () => {
  it("text query returns images ranked by shared-space cosine", async () => {
    const { index } = await populated();
    const result = await index.retrieve("red apple", { imageK: 3 });
    expect(result.images.map((image) => image.id)).toEqual(["img-apple", "img-near-apple", "img-car"]);
    expect(result.images[0]!.score).toBeCloseTo(1, 6);
    expect(result.images[1]!.score).toBeCloseTo(0.9 / Math.hypot(0.9, 0.1), 6);
    expect(result.images[2]!.score).toBeCloseTo(0, 6);
    expect(result.images[0]!.metadata).toEqual({ subject: "apple" });
    expect(result.texts[0]!.doc.id).toBe("apple-note");
    expect(result.images[0]!.mediaType).toBe("image/png");
    expect(Array.from(result.images[0]!.bytes)).toEqual([1]);
  });

  it("image-to-image retrieval", async () => {
    const { index } = await populated();
    const result = await index.retrieve({ image: png(2) }, { imageK: 2 });
    expect(result.images.map((image) => image.id)).toEqual(["img-car", "img-near-apple"]);
    expect(result.texts).toEqual([]);
  });

  it("imageK and k are independent", async () => {
    const { index } = await populated();
    const first = await index.retrieve("red apple", { k: 1, imageK: 3 });
    expect(first.texts).toHaveLength(1);
    expect(first.images).toHaveLength(3);
    const second = await index.retrieve("red apple", { k: 3, imageK: 0 });
    expect(second.texts).toHaveLength(3);
    expect(second.images).toHaveLength(0);
  });
});

describe("createVertexMultimodalEmbedder", () => {
  it("oversized image refused too_large before send", async () => {
    const f = vertexFixture(() => json(VERTEX_MULTIMODAL_IMAGE_RESPONSE));
    const embedder = await createVertex(f.options);
    const oversized: MultimodalImage = { bytes: new Uint8Array(20 * 1024 * 1024 + 1), mediaType: "image/png" };
    await expect(embedder.embedImages([{ bytes: PNG_HEADER, mediaType: "image/png" }, oversized])).rejects.toMatchObject({ code: "too_large" });
    expect(f.fetchSpy).toHaveBeenCalledTimes(0);
  });

  it("embedder request body matches the vendor shape (recorded fixture)", async () => {
    const f = vertexFixture(() => json(VERTEX_MULTIMODAL_IMAGE_RESPONSE));
    const embedder = await createVertex(f.options);
    expect(embedder.id).toBe("vertex-multimodal-embedder:multimodalembedding@001@128");
    const vectors = await embedder.embedImages([{ bytes: PNG_HEADER, mediaType: "image/png" }]);
    expect(vectors).toEqual([VERTEX_MULTIMODAL_IMAGE_RESPONSE.predictions[0]!.imageEmbedding]);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.body).toEqual(VERTEX_MULTIMODAL_IMAGE_REQUEST);
    expect(f.calls[0]!.url.endsWith("/publishers/google/models/multimodalembedding@001:predict")).toBe(true);
    expect(f.calls[0]!.headers.authorization).toBe("Bearer token");
    await embedder.embedImages([{ bytes: PNG_HEADER, mediaType: "image/png" }, { bytes: PNG_HEADER, mediaType: "image/png" }]);
    expect(f.calls).toHaveLength(3);
    for (const call of f.calls) expect((call.body as { instances: unknown[] }).instances).toHaveLength(1);
  });

  it("a missing imageEmbedding in the response rejects embed_failed with no fallback vector", async () => {
    const f = vertexFixture(() => json({ predictions: [{ textEmbedding: Array.from({ length: 128 }, () => 0.5) }], deployedModelId: "fixture" }));
    const embedder = await createVertex(f.options);
    await expect(embedder.embedImages([{ bytes: PNG_HEADER, mediaType: "image/png" }])).rejects.toMatchObject({ code: "embed_failed" });
    const wrongLength = vertexFixture(() => json({ predictions: [{ imageEmbedding: [1, 2, 3] }] }));
    await expect((await createVertex(wrongLength.options)).embedImages([{ bytes: PNG_HEADER, mediaType: "image/png" }])).rejects.toMatchObject({ code: "embed_failed" });
    const failing = vertexFixture(() => json({ error: "nope" }, 500));
    await expect((await createVertex(failing.options)).embedTexts(["red apple"])).rejects.toMatchObject({ code: "embed_failed" });
  });

  it("a location that is not a region name is a TypeError before any request", async () => {
    const f = vertexFixture(() => json(VERTEX_MULTIMODAL_IMAGE_RESPONSE));
    for (const location of ["attacker.example/x#", "US-CENTRAL1", "a".repeat(64)]) {
      let thrown: unknown;
      try { await createVertex({ ...f.options, location }); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).not.toContain(location);
    }
    expect(f.fetchSpy).toHaveBeenCalledTimes(0);
    await expect(createVertex({ ...f.options, location: "global" })).resolves.toBeDefined();
    await expect(createVertex({ ...f.options, location: "europe-west4" })).resolves.toBeDefined();
  });
});

describe("createMultimodalQueryEngine", () => {
  it("query engine sends image parts to the model and cites them", async () => {
    const { index } = await populated();
    const model = scripted();
    const engine = await createEngine({ index, provider: model.provider, k: 2, imageK: 2, maxImageTokens: 2 * RESPONSES_IMAGE_TOKEN_CEILING });
    const answer = await engine.query("red apple");
    expect(model.requests).toHaveLength(1);
    const request = model.requests[0]!;
    expect(request.agent.id).toBe("omega-multimodal-query-engine");
    expect(request.modalities).toContain("image");
    const parts = partsOf(request);
    const images = parts.filter((part) => part.type === "image");
    expect(images).toHaveLength(2);
    expect(images[0]).toMatchObject({ type: "image", mimeType: "image/png", data: Buffer.from([1]).toString("base64") });
    expect(parts.some((part) => part.type === "text" && part.text.includes("[image 1]"))).toBe(true);
    expect(parts.some((part) => part.type === "text" && part.text.includes("[text 1]") && part.text.includes("red apple"))).toBe(true);
    expect(answer.answer).toBe("It is [image 1].");
    expect(answer.sources.images[0]).toMatchObject({ label: "image 1", id: "img-apple", sent: true });
    expect(answer.sources.texts[0]).toMatchObject({ label: "text 1", id: "apple-note" });
    expect(answer.usage.inputTokens).toBe(7);
  });

  it("images past maxImageTokens are not sent and are cited with sent: false", async () => {
    const { index } = await populated();
    const model = scripted();
    const engine = await createEngine({ index, provider: model.provider, imageK: 3, maxImageTokens: 2 * RESPONSES_IMAGE_TOKEN_CEILING });
    const answer = await engine.query("red apple");
    expect(partsOf(model.requests[0]!).filter((part) => part.type === "image")).toHaveLength(2);
    expect(answer.sources.images.map((image) => [image.id, image.sent])).toEqual([
      ["img-apple", true], ["img-near-apple", true], ["img-car", false]
    ]);
  });

  it("only the first eight retrieved images are encoded; the rest are cited with sent: false", async () => {
    let reads = 0;
    const hits = Array.from({ length: 10 }, (_, i) => ({
      id: `img-${i}`, mediaType: "image/png" as const, metadata: {}, score: 1 - i / 10,
      get bytes(): Uint8Array { reads += 1; return Uint8Array.from([1]); }
    }));
    const index: MultimodalIndex = {
      addImages: async () => [],
      deleteImages: async () => undefined,
      retrieve: async () => ({ texts: [], images: hits })
    };
    const model = scripted();
    const engine = await createEngine({ index, provider: model.provider, imageK: 10, maxImageTokens: 10 * RESPONSES_IMAGE_TOKEN_CEILING });
    const answer = await engine.query("red apple");
    expect(reads).toBe(8);
    expect(partsOf(model.requests[0]!).filter((part) => part.type === "image")).toHaveLength(8);
    expect(answer.sources.images.map((image) => image.sent)).toEqual([...Array<boolean>(8).fill(true), false, false]);
  });

  it("a provider without image support gets a placeholder text part and no image bytes", async () => {
    const { index } = await populated();
    const model = scripted({ supports: ["text"] });
    const engine = await createEngine({ index, provider: model.provider, imageK: 1 });
    const answer = await engine.query("red apple");
    const request = model.requests[0]!;
    const parts = partsOf(request);
    expect(parts.some((part) => part.type === "image")).toBe(false);
    expect(parts.some((part) => part.type === "text" && part.text === "[image:image/png omitted: the model does not accept images]")).toBe(true);
    expect(request.modalities).toEqual(["text"]);
    expect(JSON.stringify(request)).not.toContain(Buffer.from([1]).toString("base64"));
    expect(answer.sources.images[0]!.sent).toBe(false);
  });
});

describe("error messages", () => {
  it("error messages carry no query text, ids or image bytes", async () => {
    const secretQuery = "secret-query-text", secretId = "secret-image-id", secretBytes = Buffer.from([7, 8, 9, 10]).toString("base64");
    const messages: string[] = [];
    const record = async (run: () => Promise<unknown>): Promise<void> => {
      try { await run(); } catch (error) { messages.push(error instanceof Error ? error.message : String(error)); }
    };
    const embedder = standIn();
    const index = await createIndex({ embedder });
    const oversized: MultimodalImage = { bytes: new Uint8Array(20 * 1024 * 1024 + 1), mediaType: "image/png" };
    await record(() => index.addImages([{ id: secretId, ...oversized }]));
    await record(() => index.addImages([{ id: secretId, bytes: Uint8Array.from([7, 8, 9, 10]), mediaType: "image/gif" as "image/png" }]));
    const aborted = new AbortController();
    aborted.abort();
    await record(() => index.retrieve(secretQuery, { signal: aborted.signal }));
    await record(() => index.retrieve(secretQuery, { k: 1000 }));
    const failing = scripted({ reply: new Error(`vendor said ${secretQuery} ${secretId} ${secretBytes}`) });
    const engine = await createEngine({ index, provider: failing.provider });
    await record(() => engine.query(secretQuery));
    const vertex = vertexFixture(() => new Response(`${secretQuery} ${secretId} ${secretBytes}`, { status: 500 }));
    await record(async () => (await createVertex(vertex.options)).embedTexts([secretQuery]));
    await record(async () => (await createVertex(vertex.options)).embedImages([{ bytes: Uint8Array.from([7, 8, 9, 10]), mediaType: "image/png" }]));
    expect(messages.length).toBeGreaterThanOrEqual(7);
    for (const message of messages) {
      expect(message).not.toContain(secretQuery);
      expect(message).not.toContain(secretId);
      expect(message).not.toContain(secretBytes);
      expect(message).not.toContain("vendor said");
    }
  });
});
