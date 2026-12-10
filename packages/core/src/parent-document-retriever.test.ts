import { expect, it, vi } from "vitest";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";
const path = "./parent-document-retriever.js";
const load = () => import(path) as Promise<typeof import("./parent-document-retriever.js")>;
const doc = (pageContent: string, metadata: Record<string, unknown> = {}): Doc => ({ pageContent, metadata });
async function setup(k = 4) {
  const api = await load();
  const vectorStore = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch: async (texts: readonly string[]) => texts.map(t => t.includes("hit") ? [1, 0] : [0, 1]) } });
  const docStore = new api.InMemoryParentDocStore();
  const options = { vectorStore, docStore, k, childSplitter: (d: Doc) => d.pageContent.split("|").map(t => doc(t)) };
  return { ...api, ...options, options, retriever: api.createParentDocumentRetriever(options) };
}
it("precise child hit returns its larger parent", async () => {
  const { retriever } = await setup();
  await retriever.addDocuments([doc("miss"), doc("hit|context")]);
  expect((await retriever.invoke("hit"))[0]?.pageContent).toBe("hit|context");
});
it("dedupes children preserving hit order and caps k", async () => {
  const { retriever } = await setup(2);
  await retriever.addDocuments([doc("hit|hit|hit"), doc("hit|other"), doc("miss")]);
  expect((await retriever.invoke("hit")).map(d => d.pageContent)).toEqual(["hit|hit|hit", "hit|other"]);
});
it("assigns explicit ids after parent splitting and generates missing ids", async () => {
  const { createParentDocumentRetriever, options } = await setup();
  const r = createParentDocumentRetriever({ ...options, parentSplitter: async () => [doc("hit"), doc("miss")] });
  await expect(r.addDocuments([doc("source")], { ids: ["a"] })).rejects.toThrow();
  expect(await r.addDocuments([doc("source")], { ids: ["a", "b"] })).toEqual(["a", "b"]);
  const ids = await r.addDocuments([doc("source")]);
  expect(new Set(ids).size).toBe(2);
  expect(ids.every(id => id.startsWith("doc_"))).toBe(true);
});
it("inserts 200000 split parents without spreading call arguments", async () => {
  const { createParentDocumentRetriever, options, docStore, vectorStore } = await setup();
  const count = 200000;
  const r = createParentDocumentRetriever({
    ...options,
    parentSplitter: () => Array.from({ length: count }, () => doc("p")),
    childSplitter: () => []
  });
  const ids = await r.addDocuments([doc("source")]);
  expect(ids).toHaveLength(count);
  expect(new Set(ids).size).toBe(count);
  const parents = await docStore.mget(ids);
  expect(parents).toHaveLength(count);
  expect(parents.every((parent, i) => parent?.id === ids[i] && parent?.pageContent === "p")).toBe(true);
  expect(await vectorStore.similaritySearch("hit")).toEqual([]);
}, 30000);
it("captures callable null-prototype store methods with their receiver", async () => {
  const { createParentDocumentRetriever, options } = await setup();
  const mget = async function (this: unknown, ids: string[]): Promise<Doc[]> {
    expect(this).toBe(docStore);
    expect(ids).toEqual(["p"]);
    return [doc("parent")];
  };
  Object.setPrototypeOf(mget, null);
  const docStore = { mget, mset: async () => {}, mdelete: async () => {} };
  const r = createParentDocumentRetriever({ ...options, docStore });
  docStore.mget = async () => { throw new Error("method was not captured"); };
  await r.addDocuments([doc("hit")], { ids: ["p"] });
  expect(await r.invoke("hit")).toEqual([doc("parent")]);
});
it("stores no parents when child add fails", async () => {
  const { createParentDocumentRetriever, options, vectorStore, docStore } = await setup();
  vi.spyOn(vectorStore, "addDocuments").mockRejectedValue(new Error("embedding failed"));
  const retriever = createParentDocumentRetriever(options);
  await expect(retriever.addDocuments([doc("hit")], { ids: ["p"] })).rejects.toThrow("embedding failed");
  expect(await docStore.mget(["p"])).toEqual([undefined]);
});
it("delete removes parents and all tracked children including replacement", async () => {
  const { retriever, vectorStore, docStore } = await setup();
  await retriever.addDocuments([doc("hit|old")], { ids: ["p"] });
  await retriever.addDocuments([doc("new")], { ids: ["p"] });
  expect((await vectorStore.similaritySearch("hit", 10)).map(d => d.pageContent)).toEqual(["new"]);
  await retriever.deleteDocuments(["p"]);
  expect(await docStore.mget(["p"])).toEqual([undefined]);
  expect(await vectorStore.similaritySearch("hit")).toEqual([]);
});
it("skips missing parents without consuming k", async () => {
  const { retriever, docStore } = await setup(1);
  await retriever.addDocuments([doc("hit"), doc("hit|valid")], { ids: ["missing", "valid"] });
  await docStore.mdelete(["missing"]);
  expect((await retriever.invoke("hit"))[0]?.pageContent).toBe("hit|valid");
});
it("copies inputs and outputs and isolates splitter mutations", async () => {
  const { createParentDocumentRetriever, options, docStore } = await setup();
  const r = createParentDocumentRetriever({ ...options, childSplitter: d => { d.pageContent = "changed"; return [doc("hit")]; } });
  const input = doc("original", { nested: { value: 1 } });
  await r.addDocuments([input], { ids: ["p"] });
  input.metadata.nested = null;
  const output = await r.invoke("hit");
  expect(output[0]).toMatchObject({ pageContent: "original", metadata: { nested: { value: 1 } } });
  output[0]!.metadata.nested = null;
  expect((await docStore.mget(["p"]))[0]?.metadata.nested).toEqual({ value: 1 });
});
it("ignores inherited options and metadata parent ids", async () => {
  const { createParentDocumentRetriever, options, vectorStore, docStore } = await setup();
  const r = createParentDocumentRetriever(Object.assign(Object.create({ k: 0, idKey: "wrong" }), { vectorStore, docStore, childSplitter: options.childSplitter }));
  await r.addDocuments([doc("hit")], { ids: ["p"] });
  expect(await r.invoke("hit")).toHaveLength(1);
  vi.spyOn(vectorStore, "similaritySearch").mockResolvedValue([doc("hit", Object.create({ parentId: "p" }))]);
  expect(await createParentDocumentRetriever(options).invoke("hit")).toEqual([]);
});
it("rejects inherited document fields and sparse input indices", async () => {
  const { retriever } = await setup();
  await expect(retriever.addDocuments([Object.create(doc("hit"))])).rejects.toThrow();
  await expect(retriever.addDocuments(new Array<Doc>(1))).rejects.toThrow();
});
it("rejects shared backing memory at parent store and retrieval boundaries", async () => {
  const { retriever, docStore } = await setup();
  const d = doc("hit", { nested: new Map([["view", new Uint8Array(new SharedArrayBuffer(4))]]) });
  await expect(docStore.mset([["p", d]])).rejects.toThrow();
  await expect(retriever.addDocuments([d])).rejects.toThrow();
});
it("rejects shared WebAssembly memory returned by external parent stores", async () => {
  const { createParentDocumentRetriever, options, docStore } = await setup();
  vi.spyOn(docStore, "mget").mockResolvedValue([doc("hit", { memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }) })]);
  const r = createParentDocumentRetriever(options);
  await r.addDocuments([doc("hit")], { ids: ["p"] });
  await expect(r.invoke("hit")).rejects.toThrow();
});
it("supports custom prototype-named idKey and empty child batches", async () => {
  const { createParentDocumentRetriever, options, vectorStore, docStore } = await setup();
  const r = createParentDocumentRetriever({ ...options, idKey: "__proto__" });
  await r.addDocuments([doc("hit")], { ids: ["p"] });
  expect(await r.invoke("hit")).toHaveLength(1);
  const empty = createParentDocumentRetriever({ ...options, childSplitter: () => [] });
  await empty.addDocuments([doc("empty")], { ids: ["e"] });
  expect((await docStore.mget(["e"]))[0]?.pageContent).toBe("empty");
  expect(await vectorStore.similaritySearch("hit", 20)).toHaveLength(1);
});
it("validates k, handles k zero, and rejects duplicate parent ids", async () => {
  const { createParentDocumentRetriever, options } = await setup();
  for (const k of [-1, 1.5, NaN, Infinity]) expect(() => createParentDocumentRetriever({ ...options, k })).toThrow();
  expect(await createParentDocumentRetriever({ ...options, k: 0 }).invoke("hit")).toEqual([]);
  await expect(createParentDocumentRetriever(options).addDocuments([doc("hit"), doc("miss")], { ids: ["p", "p"] })).rejects.toThrow();
});
it("parent store validates batches atomically and copies direct writes and reads", async () => {
  const { docStore } = await setup();
  const input = doc("original", { nested: [1] });
  await docStore.mset([["p", input]]);
  input.metadata.nested = null;
  const result = await docStore.mget(["p", "missing"]);
  expect(result[0]?.metadata.nested).toEqual([1]);
  expect(result[1]).toBeUndefined();
  result[0]!.metadata.nested = null;
  expect((await docStore.mget(["p"]))[0]?.metadata.nested).toEqual([1]);
  await expect(docStore.mset([["q", doc("valid")], ["", doc("invalid")]])).rejects.toThrow();
  expect(await docStore.mget(["q"])).toEqual([undefined]);
});
it("requires own mandatory options and ignores inherited ids and array map overrides", async () => {
  const { createParentDocumentRetriever, options } = await setup();
  expect(() => createParentDocumentRetriever(Object.create(options))).toThrow();
  const r = createParentDocumentRetriever(options);
  const docs = [doc("hit")];
  Object.setPrototypeOf(docs, Object.assign(Object.create(Array.prototype), { map: () => [] }));
  const ids = await r.addDocuments(docs, Object.create({ ids: ["inherited"] }));
  expect(ids).toHaveLength(1);
  expect(ids[0]).not.toBe("inherited");
  expect(await r.invoke("hit")).toHaveLength(1);
});
it("rejects sparse splitter output and inherited document ids do not become parent ids", async () => {
  const { createParentDocumentRetriever, options } = await setup();
  const sparse = createParentDocumentRetriever({ ...options, childSplitter: () => new Array<Doc>(1) });
  await expect(sparse.addDocuments([doc("hit")])).rejects.toThrow();
  const input = Object.assign(Object.create({ id: "inherited" }), doc("hit"));
  const ids = await createParentDocumentRetriever(options).addDocuments([input]);
  expect(ids[0]).toMatch(/^doc_/);
});
it("snapshots inputs before queued asynchronous splitting and recovers after a failed call", async () => {
  const { createParentDocumentRetriever, options } = await setup();
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const r = createParentDocumentRetriever({ ...options, childSplitter: async d => { await gate; return [doc(d.pageContent)]; } });
  const input = doc("hit");
  const write = r.addDocuments([input], { ids: ["p"] });
  input.pageContent = "mutated";
  resume();
  await write;
  expect((await r.invoke("hit"))[0]?.pageContent).toBe("hit");
  await expect(r.addDocuments([doc("bad")], { ids: [] })).rejects.toThrow();
  expect(await r.invoke("hit")).toHaveLength(1);
});
it("serializes concurrent add and delete and snapshots queued inputs", async () => {
  const { retriever, vectorStore } = await setup();
  const input = doc("hit");
  const add = retriever.addDocuments([input], { ids: ["p"] });
  input.pageContent = "changed";
  const remove = retriever.deleteDocuments(["p"]);
  await Promise.all([add, remove]);
  expect(await vectorStore.similaritySearch("hit")).toEqual([]);
});
