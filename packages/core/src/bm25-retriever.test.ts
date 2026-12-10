import { describe, expect, it } from "vitest";
import type { RetrieverDocument } from "./bm25-retriever.js";

// Load inside each test so the RED run reports missing behavior by test name.
const load = () => import("./bm25-retriever.js");
const doc = (pageContent: string, id?: string): RetrieverDocument => ({
  ...(id === undefined ? {} : { id }), pageContent, metadata: {}
});
const ids = (docs: RetrieverDocument[]) => docs.map((item) => item.id);
const ranked = (...docs: RetrieverDocument[]) => ({ invoke: async (_query: string) => docs });

describe("createBM25Retriever", () => {
  it("ranks by hand-computed Okapi term saturation and length normalization", async () => {
    const { createBM25Retriever } = await load();
    // N=4, n(apple)=3, avgdl=3; IDF=log(10/7). Scores ~.510, .594, .357, 0.
    const docs = [doc("apple", "short"), doc("apple apple apple", "repeat"),
      doc("apple pear pear", "mixed"), doc("pear pear pear pear pear", "other")];
    expect(ids(await createBM25Retriever(docs).invoke("apple")))
      .toEqual(["repeat", "short", "mixed", "other"]);
  });

  it("uses document frequency rather than total term frequency", async () => {
    const { createBM25Retriever } = await load();
    const docs = [doc("common", "common1"), doc("common", "common2"),
      doc("rare rare rare", "rare"), doc("other", "other")];
    expect(ids(await createBM25Retriever(docs, { b: 0 }).invoke("common rare")))
      .toEqual(["rare", "common1", "common2", "other"]);
  });

  it("bounds results by k, defaults to four, and permits k zero", async () => {
    const { createBM25Retriever } = await load();
    const docs = Array.from({ length: 6 }, (_, i) => doc("same", String(i)));
    expect(ids(await createBM25Retriever(docs).invoke("same"))).toEqual(["0", "1", "2", "3"]);
    expect(await createBM25Retriever(docs, { k: 0 }).invoke("same")).toEqual([]);
    expect(await createBM25Retriever(docs, { k: 20 }).invoke("same")).toHaveLength(6);
  });

  it("returns no documents for empty tokens or an empty corpus", async () => {
    const { createBM25Retriever } = await load();
    expect(await createBM25Retriever([doc("word")]).invoke(" ! ")).toEqual([]);
    expect(await createBM25Retriever([]).invoke("word")).toEqual([]);
    expect(await createBM25Retriever([doc("")]).invoke("word")).toEqual([doc("")]);
  });

  it("tokenizes Unicode letters and numbers in lowercase without stemming", async () => {
    const { createBM25Retriever } = await load();
    const retriever = createBM25Retriever([doc("run", "a"), doc("ÉCOLE 東京 １２", "b"), doc("running", "c")]);
    expect(ids(await retriever.invoke("école—東京!１２"))).toEqual(["b", "a", "c"]);
    expect(ids(await retriever.invoke("running"))).toEqual(["c", "a", "b"]);
  });

  it("uses input order for ties and unknown query terms", async () => {
    const { createBM25Retriever } = await load();
    const docs = [doc("a", "z"), doc("a", "a")];
    expect(await createBM25Retriever(docs).invoke("absent")).toEqual(docs);
    expect(await createBM25Retriever(docs).invoke("a")).toEqual(docs);
  });

  it("uses custom tokenization for both corpus and queries", async () => {
    const { createBM25Retriever } = await load();
    const calls: string[] = [];
    const retriever = createBM25Retriever([doc("A|B", "a"), doc("C", "c")], {
      tokenize: (text) => { calls.push(text); return text.split("|"); }
    });
    expect(ids(await retriever.invoke("C"))).toEqual(["c", "a"]);
    expect(calls).toEqual(["A|B", "C", "C"]);
  });

  it("deeply isolates the construction corpus and each output", async () => {
    const { createBM25Retriever } = await load();
    const original = { id: "a", pageContent: "apple", metadata: { nested: { value: 1 } } };
    const docs = [original];
    const retriever = createBM25Retriever(docs);
    original.pageContent = "changed";
    original.metadata.nested.value = 2;
    docs.length = 0;
    const first = await retriever.invoke("apple");
    expect(first).toEqual([{ id: "a", pageContent: "apple", metadata: { nested: { value: 1 } } }]);
    (first[0]!.metadata.nested as { value: number }).value = 3;
    first[0]!.pageContent = "mutated";
    expect((await retriever.invoke("apple"))[0]).toEqual({ id: "a", pageContent: "apple", metadata: { nested: { value: 1 } } });
  });

  it.each([-1, 1.5, NaN, Infinity])("rejects invalid k %s", async (k) => {
    const { createBM25Retriever } = await load();
    expect(() => createBM25Retriever([], { k })).toThrow(RangeError);
  });
  it.each([-1, NaN, Infinity])("rejects invalid k1 %s", async (k1) => {
    const { createBM25Retriever } = await load();
    expect(() => createBM25Retriever([], { k1 })).toThrow(RangeError);
  });
  it.each([-0.1, 1.1, NaN, Infinity])("rejects invalid b %s", async (b) => {
    const { createBM25Retriever } = await load();
    expect(() => createBM25Retriever([], { b })).toThrow(RangeError);
  });

  it("accepts k1 zero and b endpoints without NaN scores", async () => {
    const { createBM25Retriever } = await load();
    for (const b of [0, 1]) {
      expect(ids(await createBM25Retriever([doc("", "empty"), doc("a a", "a")], { k1: 0, b }).invoke("a")))
        .toEqual(["a", "empty"]);
    }
  });

  it("ignores inherited options and rejects inherited required document fields", async () => {
    const { createBM25Retriever } = await load();
    const options = Object.create({ k: 0, tokenize: () => { throw new Error("inherited"); } });
    expect(await createBM25Retriever([doc("a")], options).invoke("a")).toHaveLength(1);
    const inherited = Object.create({ pageContent: "a", metadata: {} }) as RetrieverDocument;
    expect(() => createBM25Retriever([inherited])).toThrow(TypeError);
    const inheritedId = Object.assign(Object.create({ id: "inherited" }), doc("a")) as RetrieverDocument;
    expect(Object.hasOwn((await createBM25Retriever([inheritedId]).invoke("a"))[0]!, "id")).toBe(false);
  });
});

describe("createEnsembleRetriever", () => {
  it("uses equal default weights and c sixty with stable ties", async () => {
    const { createEnsembleRetriever } = await load();
    const a = doc("a", "a"), b = doc("b", "b"), c = doc("c", "c");
    expect(ids(await createEnsembleRetriever([ranked(a, b), ranked(c, b)]).invoke("q"))).toEqual(["b", "a", "c"]);
  });

  it("uses weighted reciprocal ranks starting at one", async () => {
    const { createEnsembleRetriever } = await load();
    const a = doc("a", "a"), b = doc("b", "b"), c = doc("c", "c");
    // c=0: a=1, b=1/2+2=2.5, c=2/2=1. First seen breaks a/c tie.
    expect(ids(await createEnsembleRetriever([ranked(a, b), ranked(b, c)], { weights: [1, 2], c: 0 }).invoke("q")))
      .toEqual(["b", "a", "c"]);
  });

  it("preserves weighted ranking when finite weights would overflow raw sums", async () => {
    const { createEnsembleRetriever } = await load();
    const a = doc("a", "a"), b = doc("b", "b");
    const sources = [ranked(a, b), ranked(b, a), ranked(b, a)];
    // Relative scores are a=2, b=2.5; overflowing both to Infinity would choose a first.
    expect(ids(await createEnsembleRetriever(sources, {
      weights: [Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE], c: 0
    }).invoke("q"))).toEqual(["b", "a"]);
  });

  it("dedupes by id or content, retaining the first representative", async () => {
    const { createEnsembleRetriever } = await load();
    const first = doc("original", "same");
    expect(await createEnsembleRetriever([ranked(first, doc("text")), ranked(doc("different", "same"), doc("text"))]).invoke("q"))
      .toEqual([first, doc("text")]);
    expect(await createEnsembleRetriever([ranked(doc("x", ""), doc("y", ""))]).invoke("q")).toEqual([doc("x", "")]);
  });

  it("honors idKey on isolated documents", async () => {
    const { createEnsembleRetriever } = await load();
    const a = { ...doc("a", "a"), metadata: { key: "shared" } };
    const b = { ...doc("b", "b"), metadata: { key: "shared" } };
    const output = await createEnsembleRetriever([ranked(a), ranked(b)], {
      idKey: (item) => { item.pageContent = "callback mutation"; return String(item.metadata.key); }
    }).invoke("q");
    expect(output).toEqual([a]);
    expect(a.pageContent).toBe("a");
  });

  it("does not inflate scores for duplicates within a ranked list", async () => {
    const { createEnsembleRetriever } = await load();
    const a = doc("a", "a"), b = doc("b", "b");
    // Preserve original positions: a=1, b=1/3+1=4/3, not a=1+1/2.
    expect(ids(await createEnsembleRetriever([ranked(a, a, b), ranked(b)], { c: 0 }).invoke("q"))).toEqual(["b", "a"]);
  });

  it("starts every retriever concurrently and orders by source not completion", async () => {
    const { createEnsembleRetriever } = await load();
    let release!: (docs: RetrieverDocument[]) => void;
    const pending = new Promise<RetrieverDocument[]>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const first = { invoke: async (query: string) => { calls.push(query); return pending; } };
    const second = { invoke: async (query: string) => { calls.push(query); release([doc("a")]); return [doc("b")]; } };
    expect(await createEnsembleRetriever([first, second]).invoke("query")).toEqual([doc("a"), doc("b")]);
    expect(calls).toEqual(["query", "query"]);
  });

  it("propagates rejection including zero-weight sources", async () => {
    const { createEnsembleRetriever } = await load();
    const error = new Error("retrieval failed");
    await expect(createEnsembleRetriever([ranked(doc("a")), { invoke: async () => { throw error; } }], { weights: [1, 0] }).invoke("q"))
      .rejects.toBe(error);
  });

  it("isolates source arrays, weights, and returned documents", async () => {
    const { createEnsembleRetriever } = await load();
    const a = { ...doc("a"), metadata: { nested: { value: 1 } } };
    const sources = [ranked(a), ranked(doc("b"))];
    const weights = [2, 1];
    const retriever = createEnsembleRetriever(sources, { weights });
    sources.length = 0;
    weights.reverse();
    const result = await retriever.invoke("q");
    expect(result[0]).toEqual(a);
    (result[0]!.metadata.nested as { value: number }).value = 9;
    expect(a.metadata.nested.value).toBe(1);
    expect((await retriever.invoke("q"))[0]).toEqual(a);
  });

  it("returns empty for no sources and stable deduped results for all-zero weights", async () => {
    const { createEnsembleRetriever } = await load();
    expect(await createEnsembleRetriever([]).invoke("q")).toEqual([]);
    expect(await createEnsembleRetriever([ranked(doc("b"), doc("a")), ranked(doc("a"))], { weights: [0, 0] }).invoke(""))
      .toEqual([doc("b"), doc("a")]);
  });

  it.each([[1], [-1, 1], [NaN, 1], [Infinity, 1]])("rejects invalid weights %j", async (...weights) => {
    const { createEnsembleRetriever } = await load();
    expect(() => createEnsembleRetriever([ranked(), ranked()], { weights })).toThrow(RangeError);
  });
  it.each([-1, NaN, Infinity])("rejects invalid c %s", async (c) => {
    const { createEnsembleRetriever } = await load();
    expect(() => createEnsembleRetriever([], { c })).toThrow(RangeError);
  });

  it("ignores inherited ensemble options and rejects inherited invoke", async () => {
    const { createEnsembleRetriever } = await load();
    expect(await createEnsembleRetriever([ranked(doc("a"))], Object.create({ weights: [-1], c: -1 })).invoke("q"))
      .toEqual([doc("a")]);
    expect(() => createEnsembleRetriever([Object.create(ranked(doc("a")))])).toThrow(TypeError);
  });
});
