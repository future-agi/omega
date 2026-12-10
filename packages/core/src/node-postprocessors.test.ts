import { describe, expect, it as vitestIt } from "vitest";
import type * as Post from "./node-postprocessors.js";
import type * as Engine from "./query-engine.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Loaded inside each test so a missing module fails every test by name, not as one suite error.
let keywordFilter: typeof Post.keywordFilter;
let neighborExpander: typeof Post.neighborExpander;
let createInMemoryDocumentLookup: typeof Post.createInMemoryDocumentLookup;
let createQueryEngine: typeof Engine.createQueryEngine;
async function load(): Promise<void> {
  ({ keywordFilter, neighborExpander, createInMemoryDocumentLookup } = await import("./node-postprocessors.js"));
  ({ createQueryEngine } = await import("./query-engine.js"));
}
const it = (name: string, test: () => Promise<void>) => vitestIt(name, async () => { await load(); await test(); });

type Doc = { id?: string; pageContent: string; metadata: Record<string, unknown> };
const QUERY = "How are orders refunded?";

function chunk(sourceId: string, chunkIndex: number, pageContent = `${sourceId}-${chunkIndex}`): Doc {
  return { id: `${sourceId}:${chunkIndex}`, pageContent, metadata: { sourceId, chunkIndex } };
}
/** Two sources: "guide" with chunks 0..4 and "faq" with chunks 0..2. */
function corpus(): Doc[] {
  return [0, 1, 2, 3, 4].map((i) => chunk("guide", i)).concat([0, 1, 2].map((i) => chunk("faq", i)));
}
const ids = (docs: Doc[]) => docs.map((doc) => doc.id ?? doc.pageContent);
const text = (pageContent: string): Doc => ({ pageContent, metadata: {} });

describe("keywordFilter", () => {
  it("keeps documents with every required keyword and none of the excluded ones", async () => {
    const docs = [text("Refunds and returns are free."), text("Refunds take five days."), text("Returns need a receipt."), text("Nothing relevant.")];
    expect((await keywordFilter({ required: ["refunds"] }).compress(docs, QUERY)).map((d) => d.pageContent))
      .toEqual(["Refunds and returns are free.", "Refunds take five days."]);
    expect((await keywordFilter({ required: ["refunds", "returns"] }).compress(docs, QUERY)).map((d) => d.pageContent))
      .toEqual(["Refunds and returns are free."]);
    expect((await keywordFilter({ exclude: ["returns"] }).compress(docs, QUERY)).map((d) => d.pageContent))
      .toEqual(["Refunds take five days.", "Nothing relevant."]);
    expect((await keywordFilter({ required: ["refunds"], exclude: ["returns"] }).compress(docs, QUERY)).map((d) => d.pageContent))
      .toEqual(["Refunds take five days."]);
  });

  it("matches case-insensitively by default and exactly with caseSensitive", async () => {
    const docs = [text("REFUNDS are issued."), text("refunds are issued."), text("Refunds are issued.")];
    expect(await keywordFilter({ required: ["Refunds"] }).compress(docs, QUERY)).toHaveLength(3);
    expect((await keywordFilter({ required: ["Refunds"], caseSensitive: true }).compress(docs, QUERY)).map((d) => d.pageContent))
      .toEqual(["Refunds are issued."]);
    expect((await keywordFilter({ exclude: ["refunds"], caseSensitive: true }).compress(docs, QUERY)).map((d) => d.pageContent))
      .toEqual(["REFUNDS are issued.", "Refunds are issued."]);
  });

  it("matches whole words only and treats keyword characters literally", async () => {
    const docs = [text("The cat sat."), text("A category list."), text("Concatenate strings."), text("Use c++ or c#."), text("It costs $5.00 (approx).")];
    expect((await keywordFilter({ required: ["cat"] }).compress(docs, QUERY)).map((d) => d.pageContent)).toEqual(["The cat sat."]);
    expect((await keywordFilter({ exclude: ["cat"] }).compress(docs, QUERY)).map((d) => d.pageContent))
      .toEqual(["A category list.", "Concatenate strings.", "Use c++ or c#.", "It costs $5.00 (approx)."]);
    expect((await keywordFilter({ required: ["c++"] }).compress(docs, QUERY)).map((d) => d.pageContent)).toEqual(["Use c++ or c#."]);
    expect((await keywordFilter({ required: ["$5.00"] }).compress(docs, QUERY)).map((d) => d.pageContent)).toEqual(["It costs $5.00 (approx)."]);
    expect(await keywordFilter({ required: ["5x00"] }).compress([text("It costs $5.00.")], QUERY)).toEqual([]);
    expect((await keywordFilter({ required: ["refund window"] }).compress([text("The refund window is 14 days."), text("A refund, then a window.")], QUERY)).map((d) => d.pageContent))
      .toEqual(["The refund window is 14 days."]);
    expect(await keywordFilter({ required: ["naïve"] }).compress([text("A naïve plan."), text("A naïvely planned trip.")], QUERY)).toHaveLength(1);
  });

  it("treats non-ASCII letters, digits and combining marks as word characters", async () => {
    const match = async (keyword: string, ...texts: string[]) =>
      (await keywordFilter({ required: [keyword] }).compress(texts.map(text), QUERY)).map((d) => d.pageContent);
    expect(await match("cafe", "cafe au lait", "cafés", "un café", "cafe\u0301")).toEqual(["cafe au lait"]);
    expect(await match("café", "un café noir", "cafés")).toEqual(["un café noir"]);
    expect(await match("кот", "чёрный кот спит", "котик спит", "скот")).toEqual(["чёрный кот спит"]);
    expect(await match("x1", "id x1 ok", "id x12 ok", "id x1٣ ok")).toEqual(["id x1 ok"]);
  });

  it("returns an empty list without throwing when nothing passes, and keeps order and object identity", async () => {
    const docs = [text("alpha one"), text("beta two"), text("alpha three")];
    const filter = keywordFilter({ required: ["gamma"] });
    await expect(filter.compress(docs, QUERY)).resolves.toEqual([]);
    await expect(filter.compress([], QUERY)).resolves.toEqual([]);
    const kept = await keywordFilter({ required: ["alpha"] }).compress(docs, QUERY);
    expect(kept).toHaveLength(2);
    expect(kept[0]).toBe(docs[0]);
    expect(kept[1]).toBe(docs[2]);
    expect(docs).toHaveLength(3);
  });

  it("snapshots its options at creation", async () => {
    const required = ["alpha"];
    const options = { required, exclude: ["beta"] };
    const filter = keywordFilter(options);
    required[0] = "gamma";
    options.exclude.length = 0;
    expect((await filter.compress([text("alpha beta"), text("alpha"), text("gamma")], QUERY)).map((d) => d.pageContent)).toEqual(["alpha"]);
  });

  it("rejects malformed options with TypeErrors that name the option", async () => {
    const cases: [unknown, RegExp][] = [
      [null, /options/], [[], /options/], [{}, /required|exclude/],
      [{ required: "alpha" }, /required/], [{ required: [] , exclude: [] }, /required|exclude/],
      [{ required: [""] }, /required/], [{ required: [1] }, /required/], [{ required: ["a", null] }, /required/],
      [{ exclude: "beta" }, /exclude/], [{ exclude: [""] }, /exclude/], [{ exclude: [{}] }, /exclude/],
      [{ required: ["a"], caseSensitive: "yes" }, /caseSensitive/],
      [{ required: ["a"], caseSensitive: 1 }, /caseSensitive/],
      [{ required: new Array(2) }, /required/]
    ];
    for (const [options, message] of cases) {
      expect(() => keywordFilter(options as never)).toThrow(TypeError);
      expect(() => keywordFilter(options as never)).toThrow(message);
    }
    Object.defineProperty(Object.prototype, "required", { value: ["zzz"], configurable: true, writable: true });
    try {
      expect(await keywordFilter({ exclude: ["a"] }).compress([text("polluted"), text("a")], QUERY)).toEqual([text("polluted")]);
    } finally {
      delete (Object.prototype as { required?: unknown }).required;
    }
  });

  it("rejects a malformed document with a TypeError", async () => {
    await expect(keywordFilter({ required: ["a"] }).compress([{ metadata: {} } as never], QUERY)).rejects.toThrow(TypeError);
  });
});

describe("createInMemoryDocumentLookup", () => {
  it("finds chunks by sourceId and chunkIndex and returns undefined for a miss", async () => {
    const lookup = createInMemoryDocumentLookup(corpus());
    expect((await lookup.get("guide", 2))?.pageContent).toBe("guide-2");
    expect((await lookup.get("faq", 0))?.pageContent).toBe("faq-0");
    expect(await lookup.get("guide", 5)).toBeUndefined();
    expect(await lookup.get("guide", -1)).toBeUndefined();
    expect(await lookup.get("missing", 0)).toBeUndefined();
  });

  it("returns copies, so a caller mutation does not reach the stored chunk", async () => {
    const lookup = createInMemoryDocumentLookup(corpus());
    const first = (await lookup.get("guide", 1))!;
    first.pageContent = "changed";
    first.metadata.chunkIndex = 99;
    expect((await lookup.get("guide", 1))?.pageContent).toBe("guide-1");
    expect((await lookup.get("guide", 1))?.metadata.chunkIndex).toBe(1);
  });

  it("derives sourceId and chunkIndex from document order per source when asked", async () => {
    const split: Doc[] = [
      { id: "a", pageContent: "a0", metadata: { source: "a.md" } },
      { id: "b", pageContent: "b0", metadata: { source: "b.md" } },
      { id: "c", pageContent: "a1", metadata: { source: "a.md" } },
      { id: "d", pageContent: "a2", metadata: { source: "a.md" } }
    ];
    const lookup = createInMemoryDocumentLookup(split, { deriveFromOrder: true });
    expect((await lookup.get("a.md", 1))?.pageContent).toBe("a1");
    expect((await lookup.get("a.md", 2))?.pageContent).toBe("a2");
    expect((await lookup.get("b.md", 0))?.pageContent).toBe("b0");
    expect(await lookup.get("b.md", 1)).toBeUndefined();
    const custom = createInMemoryDocumentLookup([{ pageContent: "x0", metadata: { file: "f" } }, { pageContent: "x1", metadata: { file: "f" } }], { deriveFromOrder: true, sourceKey: "file" });
    expect((await custom.get("f", 1))?.pageContent).toBe("x1");
  });

  it("lets neighborExpander expand hits that carry no chunkIndex when the lookup derives positions", async () => {
    const split: Doc[] = ["a0", "a1", "a2", "a3"].map((pageContent, i) => ({ id: `id${i}`, pageContent, metadata: { source: "a.md" } }));
    const lookup = createInMemoryDocumentLookup(split, { deriveFromOrder: true });
    const hit: Doc = { id: "id1", pageContent: "a1", metadata: { source: "a.md", score: 0.9 } };
    const out = await neighborExpander({ store: lookup, mode: "both" }).compress([hit], QUERY);
    expect(out.map((d) => d.pageContent)).toEqual(["a0", "a1", "a2"]);
    expect(out[1]!.metadata.score).toBe(0.9);
  });

  it("rejects malformed arguments with TypeErrors that name the argument", async () => {
    expect(() => createInMemoryDocumentLookup("docs" as never)).toThrow(/documents/);
    expect(() => createInMemoryDocumentLookup([{ pageContent: "x", metadata: {} }])).toThrow(TypeError);
    expect(() => createInMemoryDocumentLookup([chunk("a", 0)], { deriveFromOrder: "yes" } as never)).toThrow(/deriveFromOrder/);
    expect(() => createInMemoryDocumentLookup([chunk("a", 0)], { sourceKey: "" } as never)).toThrow(/sourceKey/);
    expect(() => createInMemoryDocumentLookup([{ pageContent: "x", metadata: {} }], { deriveFromOrder: true })).toThrow(/source/);
  });
});

describe("neighborExpander", () => {
  const expand = (hits: Doc[], options: Partial<Parameters<typeof Post.neighborExpander>[0]> = {}) =>
    neighborExpander({ store: createInMemoryDocumentLookup(corpus()), ...options }).compress(hits, QUERY);

  it("adds the next chunk by default and documents that default as next", async () => {
    expect(ids(await expand([chunk("guide", 1)]))).toEqual(["guide:1", "guide:2"]);
  });

  it("supports next, previous and both modes with numNodes", async () => {
    const hit = [chunk("guide", 2)];
    expect(ids(await expand(hit, { mode: "next" }))).toEqual(["guide:2", "guide:3"]);
    expect(ids(await expand(hit, { mode: "previous" }))).toEqual(["guide:1", "guide:2"]);
    expect(ids(await expand(hit, { mode: "both" }))).toEqual(["guide:1", "guide:2", "guide:3"]);
    expect(ids(await expand(hit, { mode: "next", numNodes: 2 }))).toEqual(["guide:2", "guide:3", "guide:4"]);
    expect(ids(await expand(hit, { mode: "previous", numNodes: 2 }))).toEqual(["guide:0", "guide:1", "guide:2"]);
    expect(ids(await expand(hit, { mode: "both", numNodes: 2 }))).toEqual(["guide:0", "guide:1", "guide:2", "guide:3", "guide:4"]);
    expect(ids(await expand(hit, { mode: "both", numNodes: 0 }))).toEqual(["guide:2"]);
  });

  it("adds nothing past the edge of a source and does not cross into another source", async () => {
    expect(ids(await expand([chunk("guide", 4)], { mode: "next" }))).toEqual(["guide:4"]);
    expect(ids(await expand([chunk("guide", 0)], { mode: "previous" }))).toEqual(["guide:0"]);
    expect(ids(await expand([chunk("guide", 0)], { mode: "both", numNodes: 3 }))).toEqual(["guide:0", "guide:1", "guide:2", "guide:3"]);
    expect(ids(await expand([chunk("faq", 2)], { mode: "both", numNodes: 5 }))).toEqual(["faq:0", "faq:1", "faq:2"]);
  });

  it("stops at the first missing neighbor instead of skipping a gap", async () => {
    const sparse = [chunk("g", 0), chunk("g", 2), chunk("g", 3)];
    const out = await neighborExpander({ store: createInMemoryDocumentLookup(sparse), mode: "next", numNodes: 3 }).compress([chunk("g", 0)], QUERY);
    expect(ids(out)).toEqual(["g:0"]);
  });

  it("drops duplicates when two hits are adjacent or overlap, and keeps hit order", async () => {
    expect(ids(await expand([chunk("guide", 1), chunk("guide", 2)], { mode: "both" }))).toEqual(["guide:0", "guide:1", "guide:2", "guide:3"]);
    expect(ids(await expand([chunk("guide", 3), chunk("guide", 1)], { mode: "next" }))).toEqual(["guide:3", "guide:4", "guide:1", "guide:2"]);
    expect(ids(await expand([chunk("guide", 1), chunk("guide", 1)], { mode: "next" }))).toEqual(["guide:1", "guide:2"]);
    expect(ids(await expand([chunk("faq", 0), chunk("guide", 4), chunk("faq", 1)], { mode: "previous" }))).toEqual(["faq:0", "guide:3", "guide:4", "faq:1"]);
  });

  it("keeps hit order when a later hit sits earlier in the source than an earlier hit", async () => {
    expect(ids(await expand([chunk("guide", 2), chunk("guide", 1)], { mode: "both" }))).toEqual(["guide:2", "guide:3", "guide:0", "guide:1"]);
    expect(ids(await expand([chunk("guide", 3), chunk("guide", 2)], { mode: "previous" }))).toEqual(["guide:3", "guide:1", "guide:2"]);
    expect(ids(await expand([chunk("guide", 4), chunk("guide", 0), chunk("guide", 2)], { mode: "both" }))).toEqual(["guide:3", "guide:4", "guide:0", "guide:1", "guide:2"]);
  });

  it("puts each hit's neighbors around it in document order", async () => {
    expect(ids(await expand([chunk("guide", 4), chunk("faq", 1)], { mode: "both", numNodes: 2 })))
      .toEqual(["guide:2", "guide:3", "guide:4", "faq:0", "faq:1", "faq:2"]);
  });

  it("keeps the hit itself, with its score and metadata, rather than the stored copy", async () => {
    const hit: Doc = { id: "guide:1", pageContent: "guide-1 (retrieved)", metadata: { sourceId: "guide", chunkIndex: 1, score: 0.7 } };
    const out = await expand([hit], { mode: "both" });
    expect(out.map((d) => d.pageContent)).toEqual(["guide-0", "guide-1 (retrieved)", "guide-2"]);
    expect(out[1]!.metadata.score).toBe(0.7);
  });

  it("prefers the retrieved hit over the stored copy when an earlier hit's neighbor is itself a hit", async () => {
    const hit: Doc = { id: "guide:1", pageContent: "guide-1 (retrieved)", metadata: { sourceId: "guide", chunkIndex: 1, score: 0.7 } };
    const out = await expand([chunk("guide", 0), hit], { mode: "next" });
    expect(out.map((d) => d.pageContent)).toEqual(["guide-0", "guide-1 (retrieved)", "guide-2"]);
    expect(out[1]!.metadata.score).toBe(0.7);
  });

  it("passes through hits without a usable sourceId or chunkIndex and does not expand them", async () => {
    const odd: Doc[] = [text("plain"), { pageContent: "no index", metadata: { sourceId: "guide" } }, { pageContent: "bad index", metadata: { sourceId: "guide", chunkIndex: 1.5 } },
      { pageContent: "no source", metadata: { chunkIndex: 1 } }, chunk("guide", 3)];
    expect((await expand(odd, { mode: "both" })).map((d) => d.pageContent)).toEqual(["plain", "no index", "bad index", "no source", "guide-2", "guide-3", "guide-4"]);
    expect(await expand([])).toEqual([]);
  });

  it("does not read sourceId or chunkIndex from Object.prototype", async () => {
    const hit: Doc = text("polluted hit");
    Object.defineProperty(Object.prototype, "sourceId", { value: "guide", configurable: true, writable: true });
    Object.defineProperty(Object.prototype, "chunkIndex", { value: 1, configurable: true, writable: true });
    try {
      expect((await expand([hit], { mode: "both" })).map((d) => d.pageContent)).toEqual(["polluted hit"]);
    } finally {
      delete (Object.prototype as { sourceId?: unknown }).sourceId;
      delete (Object.prototype as { chunkIndex?: unknown }).chunkIndex;
    }
  });

  it("awaits an asynchronous lookup and asks only for the chunks it needs", async () => {
    const calls: string[] = [];
    const store: Post.DocumentLookup = {
      get: async (sourceId, chunkIndex) => { calls.push(`${sourceId}:${chunkIndex}`); return chunkIndex <= 2 ? chunk(sourceId, chunkIndex) : undefined; }
    };
    const out = await neighborExpander({ store, mode: "next", numNodes: 3 }).compress([chunk("g", 1)], QUERY);
    expect(ids(out)).toEqual(["g:1", "g:2"]);
    expect(calls).toEqual(["g:2", "g:3"]);
  });

  it("propagates a lookup failure and rejects a malformed neighbor", async () => {
    const failing: Post.DocumentLookup = { get: async () => { throw new Error("lookup down"); } };
    await expect(neighborExpander({ store: failing }).compress([chunk("g", 0)], QUERY)).rejects.toThrow("lookup down");
    const malformed: Post.DocumentLookup = { get: () => ({ metadata: {} }) as never };
    await expect(neighborExpander({ store: malformed }).compress([chunk("g", 0)], QUERY)).rejects.toThrow(TypeError);
  });

  it("rejects malformed options with TypeErrors that name the option", async () => {
    const store = createInMemoryDocumentLookup(corpus());
    const cases: [unknown, RegExp][] = [
      [null, /options/], [[], /options/], [{}, /store/], [{ store: null }, /store/], [{ store: {} }, /store/], [{ store: { get: 1 } }, /store/],
      [{ store, numNodes: -1 }, /numNodes/], [{ store, numNodes: 1.5 }, /numNodes/], [{ store, numNodes: Number.NaN }, /numNodes/],
      [{ store, numNodes: "2" }, /numNodes/], [{ store, numNodes: Number.POSITIVE_INFINITY }, /numNodes/],
      [{ store, mode: "around" }, /mode/], [{ store, mode: 1 }, /mode/], [{ store, mode: null }, /mode/]
    ];
    for (const [options, message] of cases) {
      expect(() => neighborExpander(options as never)).toThrow(TypeError);
      expect(() => neighborExpander(options as never)).toThrow(message);
    }
    expect(() => neighborExpander({ store, mode: "around" } as never)).toThrow(/next.*previous.*both/);
  });

  it("snapshots its options at creation", async () => {
    const options = { store: createInMemoryDocumentLookup(corpus()), numNodes: 1, mode: "next" as "next" | "previous" | "both" };
    const expander = neighborExpander(options);
    options.numNodes = 3;
    options.mode = "previous";
    expect(ids(await expander.compress([chunk("guide", 2)], QUERY))).toEqual(["guide:2", "guide:3"]);
  });
});

describe("inside createQueryEngine", () => {
  const answer = "Refunds take five days [1].";
  function fakeModel() {
    const prompts: string[] = [];
    const provider: ModelProvider & { prompts: string[] } = {
      id: "fake", supports: ["text"], prompts,
      generate: async (request: ModelRequest): Promise<ModelResponse> => {
        prompts.push(String(request.messages[0]?.content));
        return { content: answer, usage: { inputTokens: 3, outputTokens: 2 } };
      }
    };
    return provider;
  }
  const retrieverOf = (hits: Doc[]) => ({ invoke: async () => hits.map((doc) => ({ ...doc, metadata: { ...doc.metadata } })) });

  it("keywordFilter drops sources that lack the keyword before they reach the model", async () => {
    const hits: Doc[] = [
      { id: "a", pageContent: "Refunds take five days.", metadata: { score: 0.9 } },
      { id: "b", pageContent: "Shipping takes two days.", metadata: { score: 0.8 } },
      { id: "c", pageContent: "Refunds for sale items are final.", metadata: { score: 0.7 } }
    ];
    const model = fakeModel();
    const engine = createQueryEngine({ retriever: retrieverOf(hits), model, postprocessors: [keywordFilter({ required: ["refunds"], exclude: ["sale"] })] });
    const response = await engine.query(QUERY);
    expect(response.sources.map((s) => s.id)).toEqual(["a"]);
    expect(model.prompts[0]).toContain("Refunds take five days.");
    expect(model.prompts[0]).not.toContain("Shipping takes two days.");
    expect(model.prompts[0]).not.toContain("sale items");
  });

  it("neighborExpander adds neighboring chunks as sources, after a keywordFilter in the same list", async () => {
    const lookup = createInMemoryDocumentLookup(corpus().map((doc) => ({ ...doc, pageContent: `${doc.pageContent} refunds` })));
    const hits: Doc[] = [{ id: "guide:2", pageContent: "guide-2 refunds", metadata: { sourceId: "guide", chunkIndex: 2, score: 0.9 } }, text("Unrelated.")];
    const model = fakeModel();
    const engine = createQueryEngine({
      retriever: retrieverOf(hits), model,
      postprocessors: [keywordFilter({ required: ["refunds"] }), neighborExpander({ store: lookup, mode: "both" })]
    });
    const response = await engine.query(QUERY);
    expect(response.sources.map((s) => s.id)).toEqual(["guide:1", "guide:2", "guide:3"]);
    expect(response.sources[1]!.score).toBe(0.9);
    expect(model.prompts[0]).toContain("guide-1 refunds");
    expect(model.prompts[0]).toContain("guide-3 refunds");
    expect(model.prompts[0]).not.toContain("Unrelated.");
  });

  it("fails with postprocess_failed when expansion exceeds maxSources, as for any postprocessor", async () => {
    const engine = createQueryEngine({
      retriever: retrieverOf([chunk("guide", 2)]), model: fakeModel(), maxSources: 2,
      postprocessors: [neighborExpander({ store: createInMemoryDocumentLookup(corpus()), mode: "both" })]
    });
    await expect(engine.query(QUERY)).rejects.toMatchObject({ code: "postprocess_failed" });
  });

  it("both run inside createContextualCompressionRetriever through createCompressorPipeline", async () => {
    const { createContextualCompressionRetriever, createCompressorPipeline } = await import("./compression-retriever.js");
    const lookup = createInMemoryDocumentLookup(corpus());
    const retriever = createContextualCompressionRetriever({
      baseRetriever: retrieverOf([chunk("guide", 1), chunk("faq", 1)]),
      compressor: createCompressorPipeline([keywordFilter({ required: ["guide-1"] }), neighborExpander({ store: lookup, mode: "next" })])
    });
    expect(ids(await retriever.invoke(QUERY))).toEqual(["guide:1", "guide:2"]);
  });
});
