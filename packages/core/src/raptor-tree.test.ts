import { describe, expect, it as vitestIt } from "vitest";
import type * as Raptor from "./raptor-tree.js";
import type { ModelRequest } from "./types.js";
import { functionModel } from "./testing/scripted-model.js";
import type { Doc } from "./vector-store.js";

// Loaded inside each test rather than imported statically, so a missing module fails every test by name.
let buildRaptorTree: typeof Raptor.buildRaptorTree;
let createRaptorRetriever: typeof Raptor.createRaptorRetriever;
let raptorTreeDocs: typeof Raptor.raptorTreeDocs;
let RaptorTreeError: typeof Raptor.RaptorTreeError;
async function load(): Promise<void> {
  ({ buildRaptorTree, createRaptorRetriever, raptorTreeDocs, RaptorTreeError } = await import("./raptor-tree.js"));
}
/** `it`, after loading the module inside the test itself. */
const it = (name: string, test: () => Promise<void>) => vitestIt(name, async () => { await load(); await test(); });

// A concept stand-in embedder: each known word is a fixed vector, a text is the sum of its words' vectors.
// Animals live on axes 0-1 and vehicles on axes 2-3, so the two topics are orthogonal.
const WORDS: Record<string, number[]> = {
  cat: [1, 0.1, 0, 0], kitten: [1, 0.2, 0, 0], dog: [0.9, 0.3, 0, 0],
  car: [0, 0, 1, 0.1], truck: [0, 0, 1, 0.2], plane: [0, 0, 0.9, 0.3]
};
function vectorOf(text: string): number[] {
  const sum = [0, 0, 0, 0];
  for (const word of text.toLowerCase().split(/[^a-z]+/)) {
    const vector = WORDS[word];
    if (vector !== undefined) vector.forEach((value, axis) => { sum[axis] = (sum[axis] ?? 0) + value; });
  }
  return sum;
}
function makeEmbedder(log: { kind: string | undefined; texts: readonly string[] }[] = []) {
  return {
    dimensions: 4,
    embedBatch: async (texts: readonly string[], kind?: string) => { log.push({ kind, texts }); return texts.map(vectorOf); }
  };
}

const leaves = (): Doc[] => [
  { id: "a1", pageContent: "The cat sleeps all day.", metadata: { topic: "animals", n: 1 } },
  { id: "a2", pageContent: "A kitten chases the cat.", metadata: { topic: "animals", n: 2 } },
  { id: "a3", pageContent: "The dog barks at the cat.", metadata: { topic: "animals", n: 3 } },
  { id: "v1", pageContent: "The car needs fuel.", metadata: { topic: "vehicles", n: 4 } },
  { id: "v2", pageContent: "A truck follows the car.", metadata: { topic: "vehicles", n: 5 } },
  { id: "v3", pageContent: "The plane passes the truck.", metadata: { topic: "vehicles", n: 6 } }
];

const prompt = (request: ModelRequest) => String(request.messages[0]?.content ?? "");
/** Echoes the topic words of the cluster text, so the summary embeds onto the cluster's topic. */
function summaryModel(reply?: (text: string, call: number) => string) {
  return functionModel({
    id: "summarizer",
    respond: (request, { call }) => {
      const text = prompt(request);
      return reply !== undefined ? reply(text, call) : `Summary: ${Object.keys(WORDS).filter((word) => text.toLowerCase().includes(word)).join(" ")}`;
    }
  });
}

describe("raptor tree", () => {
  it("builds a summary level from clusters of leaf chunks with one model call per cluster", async () => {
    const model = summaryModel();
    const { tree, calls } = await buildRaptorTree(leaves(), { model, embedder: makeEmbedder(), clusterSize: 3 });
    expect(tree.version).toBe(1);
    expect(tree.dimensions).toBe(4);
    const level1 = tree.nodes.filter((node) => node.level === 1);
    expect(level1).toHaveLength(2);
    expect(level1.map((node) => [...node.sourceIds].sort()).sort()).toEqual([["a1", "a2", "a3"], ["v1", "v2", "v3"]]);
    expect(level1.every((node) => node.children.length === 3)).toBe(true);
    // Two clusters at level 1 plus the single root cluster above them.
    expect(calls).toBe(3);
    expect(model.requests).toHaveLength(3);
    expect(prompt(model.requests[0]!).startsWith("Summarize the passages below.")).toBe(true);
  });

  it("stops at one root node or at maxLevels", async () => {
    const full = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    expect(full.tree.rootIds).toHaveLength(1);
    expect(full.tree.levels).toBe(3);
    const capped = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3, maxLevels: 1 });
    expect(capped.tree.levels).toBe(2);
    expect(capped.tree.rootIds).toHaveLength(2);
    expect(capped.calls).toBe(2);
  });

  it("clustering is deterministic for the same input", async () => {
    const one = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    const two = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    expect(JSON.stringify(two.tree)).toBe(JSON.stringify(one.tree));
  });

  it("a one-member cluster joins its nearest cluster", async () => {
    // Four cat chunks and one lone dog chunk: with clusterSize 4 the split leaves the dog alone, so it joins the cats.
    const docs: Doc[] = [
      { id: "c1", pageContent: "cat", metadata: {} }, { id: "c2", pageContent: "kitten", metadata: {} },
      { id: "c3", pageContent: "cat kitten", metadata: {} }, { id: "c4", pageContent: "kitten cat cat", metadata: {} },
      { id: "d1", pageContent: "dog", metadata: {} }, { id: "p1", pageContent: "plane", metadata: {} }
    ];
    const { tree } = await buildRaptorTree(docs, { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 4 });
    const level1 = tree.nodes.filter((node) => node.level === 1);
    expect(level1.every((node) => node.children.length >= 2)).toBe(true);
    expect(level1.flatMap((node) => [...node.children]).sort()).toEqual(["c1", "c2", "c3", "c4", "d1", "p1"]);
  });

  it("collapsed retrieval scores every level and returns at most k documents", async () => {
    const { tree } = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    const retriever = createRaptorRetriever(tree, { embedder: makeEmbedder(), k: 4 });
    const found = await retriever.invoke("cat kitten dog");
    expect(found.length).toBeLessThanOrEqual(4);
    expect(found.length).toBeGreaterThan(0);
    const levels = new Set(found.map((doc) => doc.metadata.raptor_level));
    expect(levels.size).toBeGreaterThan(1);
    const scores = found.map((doc) => doc.metadata.raptor_score as number);
    expect([...scores].sort((x, y) => y - x)).toEqual(scores);
  });

  it("tree traversal descends from the roots through the top branchK children", async () => {
    const { tree } = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    const retriever = createRaptorRetriever(tree, { embedder: makeEmbedder(), mode: "tree_traversal", branchK: 1, k: 10 });
    const found = await retriever.invoke("car truck plane");
    const ids = found.map((doc) => doc.metadata.raptor_node_id);
    // One kept node per level: the root, the vehicle summary, one vehicle leaf; never an animal leaf.
    expect(found).toHaveLength(3);
    expect(found.map((doc) => doc.metadata.raptor_level).sort()).toEqual([0, 1, 2]);
    expect(ids.some((id) => ["a1", "a2", "a3"].includes(String(id)))).toBe(false);
    const leaf = found.find((doc) => doc.metadata.raptor_level === 0)!;
    expect(["v1", "v2", "v3"]).toContain(leaf.id);
  });

  it("results carry level, node id and source ids, never vectors", async () => {
    const { tree } = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    const found = await createRaptorRetriever(tree, { embedder: makeEmbedder(), k: 8 }).invoke("dog");
    for (const doc of found) {
      expect(typeof doc.metadata.raptor_level).toBe("number");
      expect(typeof doc.metadata.raptor_node_id).toBe("string");
      expect(Array.isArray(doc.metadata.raptor_source_ids)).toBe(true);
      expect(typeof doc.metadata.raptor_score).toBe("number");
      expect(JSON.stringify(doc)).not.toContain("vector");
    }
    const leaf = found.find((doc) => doc.metadata.raptor_level === 0)!;
    expect(leaf.metadata.topic).toBe("animals");
    const bare = await createRaptorRetriever(tree, { embedder: makeEmbedder(), k: 8, includeLeafMetadata: false }).invoke("dog");
    expect(bare.find((doc) => doc.metadata.raptor_level === 0)!.metadata.topic).toBeUndefined();
  });

  it("cluster text sent to the model is capped at maxSummaryInputChars", async () => {
    const model = summaryModel();
    const docs = leaves().map((doc) => ({ ...doc, pageContent: `${doc.pageContent} ${"x".repeat(2000)}` }));
    const { truncatedClusters } = await buildRaptorTree(docs, { model, embedder: makeEmbedder(), clusterSize: 3, maxSummaryInputChars: 1000 });
    expect(truncatedClusters).toBeGreaterThan(0);
    for (const request of model.requests) {
      const template = "Summarize the passages below. Keep their key facts, names and numbers. Reply with the summary only.\n\nPassages:\n";
      expect(prompt(request).length).toBeLessThanOrEqual(template.length + 1000);
    }
  });

  it("an empty or over-cap model reply fails with invalid_output and no payload", async () => {
    for (const reply of ["   ", "z".repeat(64_001)]) {
      const error = await buildRaptorTree(leaves(), { model: summaryModel(() => reply), embedder: makeEmbedder(), clusterSize: 3 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RaptorTreeError);
      expect((error as Raptor.RaptorTreeError).code).toBe("invalid_output");
      expect((error as Raptor.RaptorTreeError).stage).toBe("summarize");
      expect(String((error as Error).message)).not.toContain("zzzz");
      expect(String((error as Error).message)).not.toContain("cat");
    }
  });

  it("stops at maxCalls with max_calls and an aborted signal stops before the next call", async () => {
    const limited = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3, maxCalls: 1 }).catch((e: unknown) => e);
    expect((limited as Raptor.RaptorTreeError).code).toBe("max_calls");
    const controller = new AbortController();
    const model = summaryModel((_text, call) => { if (call === 1) controller.abort(); return "Summary: cat"; });
    const aborted = await buildRaptorTree(leaves(), { model, embedder: makeEmbedder(), clusterSize: 3, concurrency: 1, signal: controller.signal }).catch((e: unknown) => e);
    expect(aborted).toBeInstanceOf(RaptorTreeError);
    expect((aborted as Raptor.RaptorTreeError).code).toBe("aborted");
    expect(model.requests).toHaveLength(1);
  });

  it("a wrong-length or non-finite embedding fails with embedding_failed", async () => {
    const wrongLength = { dimensions: 4, embedBatch: async (texts: readonly string[]) => texts.map(() => [1, 2]) };
    const nonFinite = { dimensions: 4, embedBatch: async (texts: readonly string[]) => texts.map(() => [1, Number.NaN, 0, 0]) };
    const wrongCount = { dimensions: 4, embedBatch: async () => [[1, 0, 0, 0]] };
    for (const embedder of [wrongLength, nonFinite, wrongCount]) {
      const error = await buildRaptorTree(leaves(), { model: summaryModel(), embedder, clusterSize: 3 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RaptorTreeError);
      expect((error as Raptor.RaptorTreeError).code).toBe("embedding_failed");
      expect((error as Raptor.RaptorTreeError).stage).toBe("embed");
    }
  });

  it("an unknown mode or an out-of-range option throws invalid_option", async () => {
    const { tree } = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    const embedder = makeEmbedder();
    expect(() => createRaptorRetriever(tree, { embedder, mode: "other" as unknown as "collapsed" })).toThrow(expect.objectContaining({ code: "invalid_option" }));
    expect(() => createRaptorRetriever(tree, { embedder, k: 0 })).toThrow(expect.objectContaining({ code: "invalid_option" }));
    expect(() => createRaptorRetriever(tree, { embedder, branchK: 21 })).toThrow(expect.objectContaining({ code: "invalid_option" }));
    for (const bad of [{ clusterSize: 1 }, { clusterSize: 51 }, { maxLevels: 7 }, { concurrency: 17 }, { maxSummaryChars: 49 }, { maxCalls: 0 }]) {
      const error = await buildRaptorTree(leaves(), { model: summaryModel(), embedder, ...bad }).catch((e: unknown) => e);
      expect((error as Raptor.RaptorTreeError).code).toBe("invalid_option");
    }
  });

  it("ignores options inherited from an Object.create base", async () => {
    const inherited = Object.create({ clusterSize: 2, maxCalls: 1, k: 1 }) as Record<string, unknown>;
    inherited.model = summaryModel();
    inherited.embedder = makeEmbedder();
    const { tree, calls } = await buildRaptorTree(leaves(), inherited as unknown as Raptor.BuildRaptorTreeOptions);
    // Defaults apply: clusterSize 10 puts all six leaves in one cluster, one call, one root.
    expect(calls).toBe(1);
    expect(tree.rootIds).toHaveLength(1);
    const options = Object.create({ k: 1 }) as Record<string, unknown>;
    options.embedder = makeEmbedder();
    const found = await createRaptorRetriever(tree, options as unknown as Raptor.RaptorRetrieverOptions).invoke("cat");
    expect(found.length).toBeGreaterThan(1);
  });

  it("sends only chunk text to the model, never metadata", async () => {
    const model = summaryModel();
    const docs = leaves().map((doc) => ({ ...doc, metadata: { secretNote: "metadata-marker", ...doc.metadata } }));
    await buildRaptorTree(docs, { model, embedder: makeEmbedder(), clusterSize: 3 });
    for (const request of model.requests) {
      expect(JSON.stringify(request.messages)).not.toContain("metadata-marker");
      expect(request.tools ?? []).toEqual([]);
    }
  });

  it("raptorTreeDocs returns every node as a Doc for any vector store", async () => {
    const { tree } = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    const docs = raptorTreeDocs(tree);
    expect(docs).toHaveLength(tree.nodes.length);
    for (const [index, doc] of docs.entries()) {
      const node = tree.nodes[index]!;
      expect(doc.id).toBe(node.id);
      expect(doc.pageContent).toBe(node.text);
      expect(doc.metadata.raptor_level).toBe(node.level);
      expect(doc.metadata.raptor_node_id).toBe(node.id);
      expect(doc.metadata.raptor_children).toEqual([...node.children]);
      expect(doc.metadata.raptor_source_ids).toEqual([...node.sourceIds]);
    }
    expect(JSON.stringify(docs)).not.toContain("vector");
  });

  it("includeLeafMetadata other than true or false throws a TypeError that names the option and not the value", async () => {
    const { tree } = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    for (const bad of ["yes", 1, 0, null, "true"]) {
      const error = (() => {
        try {
          createRaptorRetriever(tree, { embedder: makeEmbedder(), includeLeafMetadata: bad as unknown as boolean });
          return undefined;
        } catch (caught: unknown) {
          return caught;
        }
      })();
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe("createRaptorRetriever: includeLeafMetadata must be true or false.");
    }
    // Undefined keeps the default (true); an explicit false turns it off.
    expect(() => createRaptorRetriever(tree, { embedder: makeEmbedder(), includeLeafMetadata: undefined as unknown as boolean })).not.toThrow();
    expect(() => createRaptorRetriever(tree, { embedder: makeEmbedder(), includeLeafMetadata: false })).not.toThrow();
  });

  it("a stored tree whose child is on the same or a higher level throws invalid_option before any search", async () => {
    const { tree } = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    const rootId = tree.rootIds[0]!;
    const selfChild = storedCopy(tree);
    const root = selfChild.nodes.find((node) => node.id === rootId)!;
    root.children = [...(root.children as string[]), rootId];
    const leafParent = storedCopy(tree);
    leafParent.nodes.find((node) => node.level === 0)!.children = [rootId];
    for (const bad of [selfChild, leafParent]) {
      // Only the factory runs here: a search over a cyclic tree would not end on a build without the check.
      expect(() => createRaptorRetriever(bad as unknown as Raptor.RaptorTree, { embedder: makeEmbedder(), mode: "tree_traversal" }))
        .toThrow(expect.objectContaining({ code: "invalid_option" }));
    }
  });

  it("a stored node without sourceIds, with null metadata, a duplicate id or a NaN vector entry throws invalid_option", async () => {
    const { tree } = await buildRaptorTree(leaves(), { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 });
    const noSources = storedCopy(tree);
    delete noSources.nodes[0]!.sourceIds;
    const nullMetadata = storedCopy(tree);
    nullMetadata.nodes[0]!.metadata = null;
    const duplicate = storedCopy(tree);
    duplicate.nodes.push({ ...duplicate.nodes[0]! });
    const notFinite = storedCopy(tree);
    notFinite.nodes[0]!.vector = [Number.NaN, 0, 0, 0];
    for (const bad of [noSources, nullMetadata, duplicate, notFinite]) {
      const stored = bad as unknown as Raptor.RaptorTree;
      expect(() => createRaptorRetriever(stored, { embedder: makeEmbedder() })).toThrow(expect.objectContaining({ code: "invalid_option" }));
      const error = (() => {
        try {
          raptorTreeDocs(stored);
          return undefined;
        } catch (caught: unknown) {
          return caught;
        }
      })();
      expect(error).toBeInstanceOf(RaptorTreeError);
      expect((error as Raptor.RaptorTreeError).code).toBe("invalid_option");
    }
  });

  it("leaf metadata that cannot be cloned fails with invalid_option, no cause and no payload", async () => {
    class Box { run = () => "clone-marker"; }
    const docs = leaves().map((doc) => ({ ...doc, metadata: { ...doc.metadata, box: new Box() } }));
    const error = await buildRaptorTree(docs, { model: summaryModel(), embedder: makeEmbedder(), clusterSize: 3 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RaptorTreeError);
    expect((error as Raptor.RaptorTreeError).code).toBe("invalid_option");
    expect((error as Error).cause).toBeUndefined();
    expect(String((error as Error).message)).not.toContain("clone-marker");
  });
});

/** A tree as it comes back from storage: a JSON round trip, with fields a test can change. */
function storedCopy(tree: Raptor.RaptorTree): { nodes: Record<string, unknown>[]; rootIds: string[] } & Record<string, unknown> {
  return JSON.parse(JSON.stringify(tree)) as { nodes: Record<string, unknown>[]; rootIds: string[] } & Record<string, unknown>;
}
