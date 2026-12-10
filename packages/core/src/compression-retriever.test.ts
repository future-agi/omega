import { expect, test } from "vitest";

const load = () => import("./compression-retriever.js");
const docs = () => ["a", "b", "c"].map(pageContent => ({ pageContent, metadata: {} }));
const embedder = { async embedBatch(texts: readonly string[]) { return texts.map(t => t === "b" ? [0, 1] : [1, 0]); } };
for (const [name, config, count] of [
  ["threshold", { similarityThreshold: 0.5 }, 2],
  ["k", { k: 1 }, 1],
  ["both", { k: 3, similarityThreshold: 0.5 }, 2],
  ["zero k", { k: 0 }, 0],
  ["inclusive threshold", { similarityThreshold: 0 }, 3],
] as const) test(name, async () => {
  const m = await load();
  expect(await m.createEmbeddingsFilter({ embedder, ...config }).compress(docs(), "q")).toHaveLength(count);
});
for (const similarityThreshold of [NaN, Infinity, -Infinity, -2, 2]) test(`invalid threshold ${similarityThreshold}`, async () => {
  const m = await load();
  expect(() => m.createEmbeddingsFilter({ embedder, similarityThreshold })).toThrow(RangeError);
});
for (const k of [-1, 0.5, Infinity, NaN]) test(`invalid k ${k}`, async () => {
  const m = await load(); expect(() => m.createEmbeddingsFilter({ embedder, k })).toThrow(RangeError);
});
test("neither", async () => { const m = await load(); expect(() => m.createEmbeddingsFilter({ embedder })).toThrow(RangeError); });
test("stable ties and copied relevanceScore", async () => {
  const m = await load(); const input = docs(); const out = await m.createEmbeddingsFilter({ embedder, k: 3 }).compress(input, "q");
  expect(out.map(d => d.pageContent)).toEqual(["a", "c", "b"]); expect(out[0]?.metadata.relevanceScore).toBe(1);
  expect(out[0]).not.toBe(input[0]); expect(input[0]?.metadata).toEqual({});
});
test("identical diagonal vectors meet threshold one despite roundoff", async () => {
  const m = await load();
  const e = { async embedBatch(texts: readonly string[]) { return texts.map(() => [1, 1]); } };
  const out = await m.createEmbeddingsFilter({ embedder: e, similarityThreshold: 1 }).compress(docs().slice(0, 1), "q");
  expect(out).toHaveLength(1);
  expect(out[0]?.metadata.relevanceScore).toBeCloseTo(1);
});
test("identical diagonal documents are redundant at threshold one", async () => {
  const m = await load();
  const e = { async embedBatch(texts: readonly string[]) { return texts.map(() => [1, 1]); } };
  const out = await m.createRedundantFilter({ embedder: e, similarityThreshold: 1 }).compress(docs().slice(0, 2), "q");
  expect(out.map(doc => doc.pageContent)).toEqual(["a"]);
});
test("half cosine boundary survives roundoff at threshold one half", async () => {
  const m = await load();
  const e = { async embedBatch(texts: readonly string[], kind?: string) { return texts.map(() => kind === "query" ? [1, 1, 0, 0] : [1, 0, 1, 0]); } };
  const out = await m.createEmbeddingsFilter({ embedder: e, similarityThreshold: 0.5 }).compress(docs().slice(0, 1), "q");
  expect(out).toHaveLength(1);
  expect(out[0]?.metadata.relevanceScore).toBeCloseTo(0.5);
});
test("redundancy drop", async () => { const m = await load(); expect((await m.createRedundantFilter({ embedder }).compress(docs(), "q")).map(d => d.pageContent)).toEqual(["a", "b"]); });
test("pipeline order", async () => { const m = await load(); const order: number[] = []; await m.createCompressorPipeline([1, 2].map(n => ({ async compress(d) { order.push(n); return d; } }))).compress(docs(), "q"); expect(order).toEqual([1, 2]); });
test("retriever wrapper", async () => { const m = await load(); const r = m.createContextualCompressionRetriever({ baseRetriever: { async invoke(q) { expect(q).toBe("q"); return docs(); } }, compressor: m.createEmbeddingsFilter({ embedder, k: 1 }) }); expect(await r.invoke("q")).toHaveLength(1); });
for (const [name, vector, score] of [["zero vector", [0, 0], 0], ["extreme", [1e308, 1e308], 1], ["tiny", [1e-300, 1e-300], 1]] as const) test(name, async () => { const m = await load(); const e = { async embedBatch(t: readonly string[]) { return t.map(() => [...vector]); } }; const out = await m.createEmbeddingsFilter({ embedder: e, k: 1 }).compress(docs(), "q"); expect(out[0]?.metadata.relevanceScore).toBeCloseTo(score); });
test("mismatch", async () => { const m = await load(); const e = { async embedBatch(t: readonly string[], kind?: string) { return t.map(() => kind === "query" ? [1] : [1, 0]); } }; await expect(m.createEmbeddingsFilter({ embedder: e, k: 1 }).compress(docs(), "q")).rejects.toThrow(TypeError); });
for (const vector of [[NaN], [Infinity], new Array<number>(2)]) test(`invalid vector ${String(vector)}`, async () => { const m = await load(); const e = { async embedBatch(t: readonly string[]) { return t.map(() => vector); } }; await expect(m.createEmbeddingsFilter({ embedder: e, k: 1 }).compress(docs(), "q")).rejects.toThrow(TypeError); });
test("sparse documents", async () => { const m = await load(); await expect(m.createEmbeddingsFilter({ embedder, k: 1 }).compress(new Array(2), "q")).rejects.toThrow(TypeError); });
test("sparse compressors", async () => { const m = await load(); expect(() => m.createCompressorPipeline(new Array(2))).toThrow(TypeError); });
test("inherited config ignored", async () => { const m = await load(); expect(() => m.createEmbeddingsFilter(Object.assign(Object.create({ k: 1 }), { embedder }))).toThrow(RangeError); });
test("inherited metadata ignored", async () => { const m = await load(); const out = await m.createEmbeddingsFilter({ embedder, k: 1 }).compress([{ pageContent: "a", metadata: Object.create({ secret: true }) }], "q"); expect(Object.hasOwn(out[0]!.metadata, "secret")).toBe(false); });
