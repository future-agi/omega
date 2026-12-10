import { expect, it } from "vitest";
import { InMemoryParentDocStore } from "./parent-document-retriever.js";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";
const path = "./auto-merging-retriever.js";
const load = () => import(path) as Promise<typeof import("./auto-merging-retriever.js")>;
const doc = (pageContent: string, metadata: Record<string, unknown> = {}, id?: string): Doc => ({ pageContent, metadata, ...(id ? { id } : {}) });

// Deterministic splitter: the size picks the separator, so every level is easy to read.
const splitter = (text: string, size: number): string[] => text.split(size >= 100 ? "###" : size >= 40 ? "||" : "|").filter(part => part.length > 0);
const sizes = [100, 40, 20];
const TEXT = "hit1|hit2|hit3|x4||hit5|hit6|hit7|x8";
// Only the first group holds hits, so which leaves rank first does not depend on tie order.
const ONE = "hit1|hit2|hit3|x4||x5|x6|x7|x8";
// A leaf containing "hit" matches the query "hit" with score 1, anything else scores 0.
const embedder = { dimensions: 2, embedBatch: async (texts: readonly string[]) => texts.map(t => (t.includes("hit") ? [1, 0] : [0, 1])) };

async function setup(extra: Record<string, unknown> = {}) {
  const api = await load();
  const vectorStore = new InMemoryVectorStore({ embedder });
  const docStore = new InMemoryParentDocStore();
  const options = { vectorStore, docStore, chunkSizes: sizes, splitter, ...extra };
  return { ...api, vectorStore, docStore, options, retriever: api.createAutoMergingRetriever(options as never) };
}

it("splitHierarchical makes nested levels whose leaves are contained in their parents", async () => {
  const { splitHierarchical, leafChunks } = await setup();
  const chunks = splitHierarchical([doc(TEXT, { source: "s" }, "d")], { chunkSizes: sizes, splitter });
  const byId = new Map(chunks.map(c => [c.id!, c]));
  expect(chunks.map(c => c.metadata.level)).toEqual([0, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2]);
  const leaves = leafChunks(chunks);
  expect(leaves).toHaveLength(8);
  for (const leaf of leaves) {
    const parent = byId.get(leaf.metadata.parentId as string)!;
    expect(parent.pageContent).toContain(leaf.pageContent);
    expect(parent.metadata.childIds).toContain(leaf.id);
    expect(leaf.metadata.source).toBe("s");
    expect(leaf.metadata.childIds).toEqual([]);
  }
  expect(chunks[0]!.metadata.parentId).toBeUndefined();
  expect(chunks[0]!.metadata.childIds).toHaveLength(2);
});

it("splitHierarchical gives the same ids for the same input", async () => {
  const { splitHierarchical } = await setup();
  const run = () => splitHierarchical([doc(TEXT), doc("hit9|x0", {}, "named")], { chunkSizes: sizes, splitter }).map(c => c.id);
  const first = run();
  expect(run()).toEqual(first);
  expect(new Set(first).size).toBe(first.length);
  expect(first.every(id => typeof id === "string" && id.length > 0)).toBe(true);
});

it("refuses chunk sizes that are not strictly decreasing or outside two to four levels", async () => {
  const { splitHierarchical, createAutoMergingRetriever, AutoMergingRetrieverError, options } = await setup();
  const bad = [[100], [100, 100], [50, 100], [100, 50, 20, 10, 5], [100, 8], [100.5, 20], []];
  for (const chunkSizes of bad) {
    expect(() => splitHierarchical([doc(TEXT)], { chunkSizes })).toThrow(AutoMergingRetrieverError);
    expect(() => createAutoMergingRetriever({ ...options, chunkSizes })).toThrow(AutoMergingRetrieverError);
  }
  for (const mergeRatio of [0, 1.5, -1, Number.NaN]) expect(() => createAutoMergingRetriever({ ...options, mergeRatio })).toThrow(AutoMergingRetrieverError);
  for (const k of [0, 101, 1.5]) expect(() => createAutoMergingRetriever({ ...options, k })).toThrow(AutoMergingRetrieverError);
  try {
    splitHierarchical([doc(TEXT)], { chunkSizes: [10] });
  } catch (error) {
    expect((error as { code: string }).code).toBe("invalid_options");
  }
});

it("indexes only leaf chunks in the vector store and every parent in the doc store", async () => {
  const { retriever, vectorStore, docStore, splitHierarchical } = await setup();
  const rootIds = await retriever.addDocuments([doc(TEXT)], { ids: ["d"] });
  const chunks = splitHierarchical([doc(TEXT, {}, "d")], { chunkSizes: sizes, splitter });
  const nonLeaf = chunks.filter(c => (c.metadata.childIds as string[]).length > 0);
  const leaves = chunks.filter(c => (c.metadata.childIds as string[]).length === 0);
  expect(rootIds).toEqual([chunks[0]!.id]);
  expect((await docStore.mget(nonLeaf.map(c => c.id!))).every(found => found !== undefined)).toBe(true);
  expect((await docStore.mget(leaves.map(c => c.id!))).every(found => found === undefined)).toBe(true);
  const stored = await vectorStore.similaritySearch("hit", 100);
  expect(stored.map(d => d.id).sort()).toEqual(leaves.map(c => c.id).sort());
});

it("merges retrieved leaves into their parent when more than the merge ratio of its children are retrieved", async () => {
  const { retriever, splitHierarchical } = await setup({ k: 3 });
  await retriever.addDocuments([doc(ONE)], { ids: ["d"] });
  const chunks = splitHierarchical([doc(ONE, {}, "d")], { chunkSizes: sizes, splitter });
  const parent = chunks.find(c => c.pageContent === "hit1|hit2|hit3|x4")!;
  const result = await retriever.invoke("hit");
  expect(result).toHaveLength(1);
  expect(result[0]!.pageContent).toBe(parent.pageContent);
  expect(result[0]!.metadata.merged).toBe(true);
  expect((result[0]!.metadata.mergedFrom as string[]).length).toBe(3);
});

it("keeps leaves when the ratio is not exceeded", async () => {
  const { retriever } = await setup({ k: 2 });
  await retriever.addDocuments([doc(ONE)], { ids: ["d"] });
  const result = await retriever.invoke("hit");
  expect(result.map(d => d.pageContent).sort()).toHaveLength(2);
  expect(result.every(d => d.metadata.merged === false)).toBe(true);
  expect(result.every(d => (d.metadata.mergedFrom as string[]).length === 0)).toBe(true);
  expect(result.every(d => d.pageContent.startsWith("hit") && !d.pageContent.includes("|"))).toBe(true);
});

it("merges up more than one level within maxMergeRounds", async () => {
  const everything = await setup({ k: 7 });
  await everything.retriever.addDocuments([doc(TEXT)], { ids: ["d"] });
  const up = await everything.retriever.invoke("hit");
  expect(up).toHaveLength(1);
  expect(up[0]!.pageContent).toBe(TEXT);
  expect(up[0]!.metadata.level).toBe(0);
  expect(up[0]!.metadata.merged).toBe(true);
  expect((up[0]!.metadata.mergedFrom as string[]).length).toBe(2);

  const capped = await setup({ k: 7, maxMergeRounds: 1 });
  await capped.retriever.addDocuments([doc(TEXT)], { ids: ["d"] });
  const one = await capped.retriever.invoke("hit");
  expect(one.map(d => d.pageContent).sort()).toEqual(["hit1|hit2|hit3|x4", "hit5|hit6|hit7|x8"]);
});

it("returns merged results deduplicated and ordered by score with mergedFrom ids", async () => {
  // Score is the share of "a" in the text, so the merged parent takes the best child score.
  const scored = { dimensions: 2, embedBatch: async (texts: readonly string[]) => texts.map(t => [(t.match(/a/g) ?? []).length, (t.match(/b/g) ?? []).length]) };
  const api = await load();
  const vectorStore = new InMemoryVectorStore({ embedder: scored });
  const retriever = api.createAutoMergingRetriever({ vectorStore, chunkSizes: sizes, splitter, k: 8 });
  const text = "aaab|aab|ab|bbb||ab|bb|bbb|bbbb";
  await retriever.addDocuments([doc(text), doc(text)], { ids: ["one", "two"] });
  const result = await retriever.invoke("a");
  const contents = result.map(d => d.pageContent);
  expect(new Set(result.map(d => d.id)).size).toBe(result.length);
  expect(contents[0]).toBe("aaab|aab|ab|bbb");
  expect(result[0]!.metadata.merged).toBe(true);
  const ids = result[0]!.metadata.mergedFrom as string[];
  expect(ids.length).toBeGreaterThanOrEqual(3);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.every(id => typeof id === "string")).toBe(true);
});

it("keeps children when the parent is missing from the doc store and reports it", async () => {
  const { retriever, docStore, splitHierarchical } = await setup({ k: 3 });
  const events: unknown[] = [];
  const api = await load();
  const vectorStore = new InMemoryVectorStore({ embedder });
  const reporting = api.createAutoMergingRetriever({ vectorStore, docStore, chunkSizes: sizes, splitter, k: 3, diagnostics: (event: unknown) => events.push(event) });
  await reporting.addDocuments([doc(ONE)], { ids: ["d"] });
  const chunks = splitHierarchical([doc(ONE, {}, "d")], { chunkSizes: sizes, splitter });
  const parent = chunks.find(c => c.pageContent === "hit1|hit2|hit3|x4")!;
  await docStore.mdelete([parent.id!]);
  const result = await reporting.invoke("hit");
  expect(result).toHaveLength(3);
  expect(result.every(d => d.metadata.merged === false)).toBe(true);
  expect(events).toHaveLength(1);
  expect((events[0] as { code: string; parentId: string }).code).toBe("missing_parent");
  expect((events[0] as { parentId: string }).parentId).toBe(parent.id);
  // Without a diagnostics callback the query still succeeds.
  await docStore.mdelete([parent.id!]);
  expect(await retriever.invoke("hit")).toBeDefined();
});

it("ignores options inherited from an Object.create base", async () => {
  const api = await load();
  const vectorStore = new InMemoryVectorStore({ embedder });
  const polluted = Object.create({ mergeRatio: 0.01, k: 1, maxMergeRounds: 0, chunkOverlap: 5 });
  Object.assign(polluted, { vectorStore, chunkSizes: sizes, splitter });
  const retriever = api.createAutoMergingRetriever(polluted);
  await retriever.addDocuments([doc(TEXT)], { ids: ["d"] });
  // Defaults apply (k = 6, ratio 0.5, two rounds): the six hits merge into the root.
  const result = await retriever.invoke("hit");
  expect(result).toHaveLength(1);
  expect(result[0]!.pageContent).toBe(TEXT);
  const inheritedIds = Object.create({ ids: ["x"] });
  const added = await retriever.addDocuments([doc("hit|x")], inheritedIds);
  expect(added).toHaveLength(1);
  expect(added[0]).not.toContain("x:");
});

it("deleteDocuments removes the leaves and parents of a document", async () => {
  const { retriever, vectorStore, docStore } = await setup();
  const rootIds = await retriever.addDocuments([doc(TEXT)], { ids: ["d"] });
  await retriever.deleteDocuments(rootIds);
  expect(await vectorStore.similaritySearch("hit", 100)).toEqual([]);
  expect(await docStore.mget(rootIds)).toEqual([undefined]);
  expect(await retriever.invoke("hit")).toEqual([]);
});

const A_TEXT = "hit1|x||hit2|y###hit3|z||w";
const B_TEXT = "hit9|q||r|s###hit8|t";
const storedIds = async (vectorStore: InMemoryVectorStore) => (await vectorStore.similaritySearch("hit", 100)).map(d => d.id!).sort();

it("keeps each source's roots separate when one source id is a prefix of another's chunk ids", async () => {
  const { retriever, vectorStore } = await setup({ k: 100 });
  const roots = await retriever.addDocuments([doc(A_TEXT), doc(B_TEXT)], { ids: ["a", "a:L0:1"] });
  expect(roots).toEqual(["a:L0:0", "a:L0:1", "a:L0:1:L0:0", "a:L0:1:L0:1"]);
  // Re-adding the second source with shorter text drops its stale chunks and leaves the first source alone.
  await retriever.addDocuments([doc("hit5")], { ids: ["a:L0:1"] });
  const ids = await storedIds(vectorStore);
  expect(ids.filter(id => id.startsWith("a:L0:1:L2:"))).toEqual(["a:L0:1:L2:0"]);
  expect(ids.filter(id => id.startsWith("a:L2:")).length).toBeGreaterThan(0);
});

it("does not delete another source's chunks when a source id that prefixes its chunk ids is added again", async () => {
  const { retriever, vectorStore } = await setup({ k: 100 });
  await retriever.addDocuments([doc(A_TEXT), doc(B_TEXT)], { ids: ["a", "a:L0:1"] });
  const before = (await storedIds(vectorStore)).filter(id => id.startsWith("a:L0:1:L"));
  expect(before.length).toBeGreaterThan(0);
  await retriever.addDocuments([doc("hit7")], { ids: ["a"] });
  const after = (await storedIds(vectorStore)).filter(id => id.startsWith("a:L0:1:L"));
  expect(after).toEqual(before);
});

for (const [label, bad] of [["a function", () => 1], ["a symbol", Symbol("secretvalue")]] as const) {
  it(`refuses metadata holding ${label} with a typed error that holds no value text`, async () => {
    const { splitHierarchical, retriever } = await setup();
    for (const run of [
      () => splitHierarchical([doc(TEXT, { bad })], { chunkSizes: sizes, splitter }),
      () => retriever.addDocuments([doc(TEXT, { bad })])
    ]) {
      const error = await Promise.resolve().then(run).catch((e: unknown) => e) as Error & { code?: string };
      expect(error.name).toBe("AutoMergingRetrieverError");
      expect(error.code).toBe("invalid_options");
      expect(error.message).toBe("metadata must be cloneable.");
      expect(error.cause).toBeUndefined();
      expect(error.message).not.toContain("secretvalue");
    }
  });
}

it("refuses a document over the character cap before any splitting", async () => {
  let calls = 0;
  const { retriever } = await setup({ splitter: (text: string, size: number) => { calls += 1; return splitter(text, size); } });
  const error = await retriever.addDocuments([doc("x".repeat(1_000_001))]).catch((e: unknown) => e) as Error & { code?: string };
  expect(error.name).toBe("AutoMergingRetrieverError");
  expect(error.code).toBe("invalid_options");
  expect(calls).toBe(0);
});

it("refuses a call that would make more chunks than the chunk cap", async () => {
  const { splitHierarchical } = await setup();
  const many = "a|".repeat(10_001);
  const error = (() => { try { splitHierarchical([doc(many)], { chunkSizes: sizes, splitter: (text: string) => text.split("|").filter(p => p.length > 0) }); } catch (e) { return e as Error & { code?: string }; } })();
  expect(error?.name).toBe("AutoMergingRetrieverError");
  expect(error?.code).toBe("invalid_options");
});
