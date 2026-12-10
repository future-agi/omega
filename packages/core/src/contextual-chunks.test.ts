import { beforeEach, describe, expect, it } from "vitest";
import { createBM25Retriever } from "./bm25-retriever.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryVectorStore } from "./vector-store.js";
import type { ModelRequest } from "./types.js";

type Module = typeof import("./contextual-chunks.js");
let mod: Module;
// Imported per test so that, before the module exists, every test fails by its own name.
beforeEach(async () => {
  mod = await import("./contextual-chunks.js");
});

const prompt = (request: ModelRequest): string => String(request.messages[0]?.content ?? "");

const DOC_TEXT = "Acme Corp quarterly report.\n\nRevenue grew by 3% over the previous quarter.\n\nThe company expects further growth.";
const documents = [{ pageContent: DOC_TEXT, metadata: { title: "Acme Q2 2024 report", source: "acme.md" } }];
const split = (doc: { pageContent: string; metadata?: Record<string, unknown> }) =>
  doc.pageContent.split("\n\n").map((pageContent) => ({ pageContent, metadata: { ...doc.metadata } }));
const contextOf = (request: ModelRequest) => `Context for: ${/<chunk>\n([\s\S]*?)\n<\/chunk>/.exec(prompt(request))?.[1] ?? "?"}`;

describe("contextualizeChunks", () => {
  it("prepends model context to each chunk and keeps the original in originalContent", async () => {
    const provider = functionModel({ respond: contextOf });
    const out = await mod.contextualizeChunks({ provider, documents, splitter: split });
    expect(out).toHaveLength(3);
    expect(out[1]!.context).toBe("Context for: Revenue grew by 3% over the previous quarter.");
    expect(out[1]!.pageContent).toBe("Context for: Revenue grew by 3% over the previous quarter.\n\nRevenue grew by 3% over the previous quarter.");
    expect(out[1]!.originalContent).toBe("Revenue grew by 3% over the previous quarter.");
    expect(out[1]!.metadata).toMatchObject({ title: "Acme Q2 2024 report", context: out[1]!.context });
    expect(provider.requests).toHaveLength(3);
  });

  it("metadata mode leaves pageContent unchanged and sets the context key", async () => {
    const provider = functionModel({ respond: () => "Situating text." });
    const out = await mod.contextualizeChunks({ provider, documents, splitter: split, mode: "metadata", metadataKey: "situated" });
    expect(out.map((chunk) => chunk.pageContent)).toEqual(DOC_TEXT.split("\n\n"));
    expect(out.every((chunk) => chunk.metadata.situated === "Situating text.")).toBe(true);
    expect(out[0]!.metadata).not.toHaveProperty("context");
  });

  it("sends the whole document before the chunk in the filled template", async () => {
    const provider = functionModel({ respond: () => "ok" });
    await mod.contextualizeChunks({ provider, documents, splitter: split });
    for (const request of provider.requests) {
      const text = prompt(request);
      expect(text).toContain(`<document>\n${DOC_TEXT}\n</document>`);
      expect(text.indexOf("<document>")).toBeLessThan(text.indexOf("<chunk>"));
      expect(text).toContain("short succinct context to situate this chunk within the overall document");
    }
    expect(mod.CONTEXTUAL_CHUNK_TEMPLATE).toContain("{document}");
    expect(mod.CONTEXTUAL_CHUNK_TEMPLATE).toContain("{chunk}");
  });

  it("rejects a custom template without {document} and {chunk}", async () => {
    const provider = functionModel({ respond: () => "ok" });
    await expect(mod.contextualizeChunks({ provider, documents, splitter: split, template: "Only {chunk}" })).rejects.toBeInstanceOf(TypeError);
    await expect(mod.contextualizeChunks({ provider, documents, splitter: split, template: "Only {document}" })).rejects.toBeInstanceOf(TypeError);
    expect(provider.requests).toHaveLength(0);
    const ok = await mod.contextualizeChunks({ provider, documents, splitter: split, template: "D={document} C={chunk}" });
    expect(prompt(provider.requests[0]!)).toBe(`D=${DOC_TEXT} C=Acme Corp quarterly report.`);
    expect(ok).toHaveLength(3);
  });

  it("caps context length and raises empty_output on blank output", async () => {
    const long = functionModel({ respond: () => `  ${"x".repeat(50)}  ` });
    const out = await mod.contextualizeChunks({ provider: long, documents, splitter: split, maxContextChars: 10 });
    expect(out[0]!.context).toBe("x".repeat(10));
    const blank = functionModel({ respond: () => "   \n " });
    const error = await mod.contextualizeChunks({ provider: blank, documents, splitter: split }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(mod.ContextualChunkError);
    expect((error as InstanceType<Module["ContextualChunkError"]>).code).toBe("empty_output");
  });

  it("maxCalls is checked before any model call", async () => {
    const provider = functionModel({ respond: () => "ok" });
    const error = await mod.contextualizeChunks({ provider, documents, splitter: split, maxCalls: 2 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(mod.ContextualChunkError);
    expect((error as InstanceType<Module["ContextualChunkError"]>).code).toBe("max_calls");
    expect((error as InstanceType<Module["ContextualChunkError"]>).calls).toBe(0);
    expect(provider.requests).toHaveLength(0);
    await expect(mod.contextualizeChunks({ provider, documents, splitter: split, maxCalls: 0 })).rejects.toBeInstanceOf(TypeError);
  });

  it("honours concurrency and returns results in input order", async () => {
    let running = 0;
    let peak = 0;
    const provider = functionModel({
      respond: async (request) => {
        running += 1;
        peak = Math.max(peak, running);
        const chunk = /<chunk>\n([\s\S]*?)\n<\/chunk>/.exec(prompt(request))![1]!;
        await new Promise((resolve) => setTimeout(resolve, chunk.startsWith("Acme") ? 30 : 1));
        running -= 1;
        return `ctx ${chunk.slice(0, 4)}`;
      }
    });
    const out = await mod.contextualizeChunks({ provider, documents, splitter: split, concurrency: 2 });
    expect(peak).toBe(2);
    expect(out.map((chunk) => chunk.context)).toEqual(["ctx Acme", "ctx Reve", "ctx The"]);
    const serial = await mod.contextualizeChunks({ provider, documents, splitter: split, concurrency: 1 });
    expect(peak).toBe(2);
    expect(serial).toHaveLength(3);
  });

  it("abort stops before the next call", async () => {
    const controller = new AbortController();
    const reason = new Error("stop now");
    const provider = functionModel({ respond: () => { controller.abort(reason); return "ok"; } });
    await expect(mod.contextualizeChunks({ provider, documents, splitter: split, concurrency: 1, signal: controller.signal })).rejects.toBe(reason);
    expect(provider.requests).toHaveLength(1);
    const early = new AbortController();
    early.abort(reason);
    await expect(mod.contextualizeChunks({ provider, documents, splitter: split, signal: early.signal })).rejects.toBe(reason);
    expect(provider.requests).toHaveLength(1);
  });

  it("model failure is a typed error with no document or chunk text", async () => {
    const provider = functionModel({ respond: () => { throw new Error(`leak ${DOC_TEXT}`); } });
    const error = await mod.contextualizeChunks({ provider, documents, splitter: split, concurrency: 1 }).catch((e: unknown) => e) as InstanceType<Module["ContextualChunkError"]>;
    expect(error).toBeInstanceOf(mod.ContextualChunkError);
    expect(error.code).toBe("model_failed");
    expect(error.calls).toBe(1);
    expect(error.message).not.toContain("Acme");
    expect(error.message).not.toContain("Revenue");
    expect(error.cause).toBeUndefined();
  });

  it("oversized document: error, truncate and skip strategies", async () => {
    const big = [{ pageContent: `${"a ".repeat(200)}\n\nNEEDLE section.\n\n${"b ".repeat(200)}`, metadata: { title: "Big" } }];
    const provider = functionModel({ respond: () => "ctx" });
    const error = await mod.contextualizeChunks({ provider, documents: big, splitter: split, maxDocumentChars: 100 }).catch((e: unknown) => e) as InstanceType<Module["ContextualChunkError"]>;
    expect(error.code).toBe("oversized_document");
    expect(error.calls).toBe(0);
    expect(provider.requests).toHaveLength(0);

    const truncated = await mod.contextualizeChunks({ provider, documents: big, splitter: split, maxDocumentChars: 100, oversizedDocument: "truncate" });
    expect(truncated).toHaveLength(3);
    for (const request of provider.requests) expect(/<document>\n([\s\S]*?)\n<\/document>/.exec(prompt(request))![1]!.length).toBeLessThanOrEqual(100);
    expect(prompt(provider.requests[1]!)).toContain("NEEDLE");

    const before = provider.requests.length;
    const skipped = await mod.contextualizeChunks({ provider, documents: big, splitter: split, maxDocumentChars: 100, oversizedDocument: "skip" });
    expect(provider.requests).toHaveLength(before);
    expect(skipped).toHaveLength(3);
    expect(skipped[0]!.metadata.contextSkipped).toBe(true);
    expect(skipped[0]!.pageContent).toBe(skipped[0]!.originalContent);
    expect(skipped[0]!.context).toBe("");
  });

  it("does not mutate inputs and clones metadata", async () => {
    const input = [{ pageContent: DOC_TEXT, metadata: { title: "T", nested: { tags: ["a"] } } }];
    const snapshot = structuredClone(input);
    const provider = functionModel({ respond: () => "ctx" });
    const out = await mod.contextualizeChunks({ provider, documents: input, splitter: split });
    expect(input).toEqual(snapshot);
    (out[0]!.metadata.nested as { tags: string[] }).tags.push("b");
    expect(input[0]!.metadata.nested.tags).toEqual(["a"]);
    expect(out[0]!.metadata.nested).not.toBe(out[1]!.metadata.nested);
  });

  it("accepts chunks tagged with their documentIndex instead of a splitter", async () => {
    const provider = functionModel({ respond: contextOf });
    const out = await mod.contextualizeChunks({
      provider,
      documents,
      chunks: [{ id: "c1", documentIndex: 0, pageContent: "Revenue grew by 3% over the previous quarter.", metadata: { page: 2 } }]
    });
    expect(out[0]).toMatchObject({ id: "c1", metadata: { page: 2 } });
    await expect(mod.contextualizeChunks({ provider, documents, chunks: [{ documentIndex: 5, pageContent: "x" }] })).rejects.toBeInstanceOf(TypeError);
    await expect(mod.contextualizeChunks({ provider, documents } as never)).rejects.toBeInstanceOf(TypeError);
  });
});

describe("addChunkHeaders", () => {
  it("addChunkHeaders builds title and section header deterministically", async () => {
    const chunks = [
      { id: "a", pageContent: "Body text.", metadata: { title: "Guide", source: "guide.md", h1: "Billing", h2: "Refunds" } },
      { pageContent: "Other.", metadata: { source: "other.md" } }
    ];
    const snapshot = structuredClone(chunks);
    const out = mod.addChunkHeaders(chunks);
    expect(out[0]!.pageContent).toBe("Document: Guide\nSection: Billing > Refunds\n\nBody text.");
    expect(out[0]!.metadata.chunkHeader).toBe("Document: Guide\nSection: Billing > Refunds");
    expect(out[1]!.pageContent).toBe("Document: other.md\n\nOther.");
    expect(chunks).toEqual(snapshot);
    expect(mod.addChunkHeaders(chunks)).toEqual(out);
    const custom = mod.addChunkHeaders(chunks, { header: (doc) => `# ${String(doc.metadata.source)}`, separator: "\n" });
    expect(custom[0]!.pageContent).toBe("# guide.md\nBody text.");
    const capped = mod.addChunkHeaders([{ pageContent: "x", metadata: { title: "t".repeat(1000) } }]);
    expect(capped[0]!.metadata.chunkHeader as string).toHaveLength(mod.CHUNK_HEADER_MAX_CHARS);
  });
});

describe("contextual indexing", () => {
  const corpus = [{ pageContent: "Revenue grew by 3% over the previous quarter.", metadata: { title: "Zephyrco report" } }];

  it("contextual BM25 finds a chunk the raw chunk text misses", async () => {
    // BM25 returns zero-score documents too, so ask for the top one: the raw tie falls to the first chunk.
    const provider = functionModel({ respond: (request) => prompt(request).includes("<chunk>\nRevenue grew") ? "From the Zephyrco quarterly report, second quarter results." : "Unrelated note." });
    const chunks = [{ id: "other", documentIndex: 0, pageContent: "Office plants need water." }, { id: "rev", documentIndex: 0, pageContent: corpus[0]!.pageContent }];
    const out = await mod.contextualizeChunks({ provider, documents: corpus, chunks });
    const raw = createBM25Retriever(chunks.map((chunk) => ({ id: chunk.id, pageContent: chunk.pageContent, metadata: {} })), { k: 1 });
    const contextual = createBM25Retriever(out, { k: 1 });
    expect((await raw.invoke("zephyrco")).map((doc) => doc.id)).toEqual(["other"]);
    expect((await contextual.invoke("zephyrco")).map((doc) => doc.id)).toEqual(["rev"]);
  });

  it("contextual chunks index into InMemoryVectorStore and return by id", async () => {
    const WORDS = ["zephyrco", "revenue", "other"];
    const embedder = {
      dimensions: WORDS.length,
      embedBatch: async (texts: string[]) => texts.map((text) => WORDS.map((word) => text.toLowerCase().split(/[^a-z]+/).filter((w) => w === word).length))
    };
    const provider = functionModel({ respond: () => "Zephyrco report." });
    const out = await mod.contextualizeChunks({
      provider,
      documents: corpus,
      chunks: [
        { id: "rev", documentIndex: 0, pageContent: "Revenue grew by 3% over the previous quarter." },
        { id: "oth", documentIndex: 0, pageContent: "Other words only." }
      ]
    });
    const store = new InMemoryVectorStore({ embedder });
    await store.addDocuments(out);
    const hits = await store.similaritySearch("zephyrco revenue", 1);
    expect(hits[0]!.id).toBe("rev");
  });
});

// A string with a lone surrogate does not survive a UTF-8 round trip.
const wellFormed = (text: string): boolean => Buffer.from(text, "utf8").toString("utf8") === text;
const EMOJI = "\u{1F600}";

describe("contextual chunk repairs", () => {
  it("cuts the context on a code-point boundary", async () => {
    const provider = functionModel({ respond: () => EMOJI.repeat(5) });
    const out = await mod.contextualizeChunks({ provider, documents, splitter: split, maxContextChars: 3 });
    expect(wellFormed(out[0]!.context)).toBe(true);
    expect(out[0]!.context.length).toBeLessThanOrEqual(3);
    expect(out[0]!.context).not.toBe("");
  });

  it("cuts the header on a code-point boundary", () => {
    const out = mod.addChunkHeaders([{ pageContent: "x", metadata: { title: `a${EMOJI.repeat(200)}` } }]);
    const header = out[0]!.metadata.chunkHeader as string;
    expect(header.length).toBeLessThanOrEqual(mod.CHUNK_HEADER_MAX_CHARS);
    expect(wellFormed(header)).toBe(true);
    expect(wellFormed(out[0]!.pageContent)).toBe(true);
  });

  it("cuts the truncated document window on code-point boundaries", async () => {
    const provider = functionModel({ respond: () => "ctx" });
    const emojiDocs = [{ pageContent: EMOJI.repeat(100), metadata: {} }];
    const chunks = [{ documentIndex: 0, pageContent: EMOJI.repeat(2), metadata: { startIndex: 100 } }];
    await mod.contextualizeChunks({ provider, documents: emojiDocs, chunks, maxDocumentChars: 51, oversizedDocument: "truncate" });
    expect(provider.requests).toHaveLength(1);
    expect(wellFormed(prompt(provider.requests[0]!))).toBe(true);
  });

  it("adds no header when a custom header returns undefined or null", () => {
    for (const empty of [undefined, null]) {
      const out = mod.addChunkHeaders([{ pageContent: "Body.", metadata: {} }], { header: () => empty as unknown as string });
      expect(out[0]!.pageContent).toBe("Body.");
      expect(out[0]!.metadata.chunkHeader).toBeUndefined();
    }
  });

  it("refuses a hole in documents or chunks before any model call", async () => {
    const provider = functionModel({ respond: () => "ctx" });
    // eslint-disable-next-line no-sparse-arrays
    const holeyDocs = [documents[0], , documents[0]] as unknown as typeof documents;
    const a = await mod.contextualizeChunks({ provider, documents: holeyDocs, splitter: split }).catch((e: unknown) => e);
    expect(a).toBeInstanceOf(mod.ContextualChunkError);
    expect((a as InstanceType<Module["ContextualChunkError"]>).code).toBe("invalid_input");
    const holeyChunks = [{ documentIndex: 0, pageContent: "a" }, , { documentIndex: 0, pageContent: "b" }] as unknown as { documentIndex: number; pageContent: string }[];
    const b = await mod.contextualizeChunks({ provider, documents, chunks: holeyChunks }).catch((e: unknown) => e);
    expect(b).toBeInstanceOf(mod.ContextualChunkError);
    expect((b as InstanceType<Module["ContextualChunkError"]>).code).toBe("invalid_input");
    expect(provider.requests).toHaveLength(0);
    // eslint-disable-next-line no-sparse-arrays
    expect(() => mod.addChunkHeaders([{ pageContent: "a", metadata: {} }, , { pageContent: "b", metadata: {} }] as never)).toThrow(mod.ContextualChunkError);
  });
});
