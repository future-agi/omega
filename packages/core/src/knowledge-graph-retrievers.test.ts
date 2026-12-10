import { beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "./canonical-json.js";
import type { KnowledgeGraphStore } from "./knowledge-graph-index.js";
import { functionModel } from "./testing/scripted-model.js";
import type { ModelRequest } from "./types.js";
import { InMemoryVectorStore } from "./vector-store.js";
import type { Doc, VectorStore } from "./vector-store.js";

type Module = typeof import("./knowledge-graph-index.js");
let mod: Module;
// Imported per test so that, before the new exports exist, every test fails by its own name.
beforeEach(async () => {
  mod = await import("./knowledge-graph-index.js");
});

const prompt = (request: ModelRequest): string => String(request.messages[0]?.content ?? "");
const isExtraction = (text: string): boolean => text.startsWith("Extract knowledge-graph triplets");
const isRetrieval = (text: string): boolean => text.startsWith("List up to");

const chunks: Doc[] = [
  { id: "c1", pageContent: "Ada Lovelace worked with Charles Babbage.", metadata: { source: "history.md" } },
  { id: "c2", pageContent: "charles babbage designed the Analytical Engine.", metadata: { source: "history.md" } }
];

/** Answers extraction by the chunk text and retrieval with a fixed entity list. */
function graphModel(entities: string[] = ["Ada Lovelace"]) {
  return functionModel({
    respond: (request) => {
      const text = prompt(request);
      if (isRetrieval(text)) return JSON.stringify({ entities });
      if (!isExtraction(text)) throw new Error("unexpected prompt");
      if (text.includes("Ada Lovelace worked")) {
        return JSON.stringify({ triplets: [{ subject: "Ada Lovelace", relation: "worked with", object: "Charles Babbage" }] });
      }
      return JSON.stringify({ triplets: [{ subject: "charles babbage", relation: "designed", object: "Analytical Engine" }] });
    }
  });
}

const question = "Who did the Countess of Lovelace work with?";
const table: Record<string, number[]> = {
  "Ada Lovelace": [1, 0, 0],
  "Charles Babbage": [0, 1, 0],
  "Analytical Engine": [0, 0, 1],
  "Who did the Countess of Lovelace work with?": [0.98, 0.2, 0]
};
const embedder = { dimensions: 3, embedBatch: async (texts: readonly string[]) => texts.map((text) => [...(table[text] ?? [0.1, 0.1, 0.1])]) };

/** An object-literal vector store that counts calls and delegates to an in-memory store. */
function countingStore() {
  const inner = new InMemoryVectorStore({ embedder });
  const added: { docs: Doc[]; options: { ids?: string[] } | undefined }[] = [];
  const state = { searches: 0, failSearch: false };
  const store: VectorStore = {
    addDocuments: async (docs, options) => { added.push({ docs, options }); return inner.addDocuments(docs, options); },
    similaritySearch: async (query, k, filter) => {
      state.searches += 1;
      if (state.failSearch) throw new Error("secret-query-text");
      return inner.similaritySearch(query, k, filter);
    },
    similaritySearchWithScore: (query, k, filter) => inner.similaritySearchWithScore(query, k, filter),
    delete: (...args: Parameters<VectorStore["delete"]>) => inner.delete(...args)
  } as VectorStore;
  return { store, inner, added, state };
}

describe("entity vector store", () => {
  it("insert writes one entity document per distinct entity name to entityVectorStore", async () => {
    const { store, added } = countingStore();
    const index = mod.createKnowledgeGraphIndex({ model: graphModel(), entityVectorStore: store });
    await index.insert(chunks);
    expect(added).toHaveLength(1);
    const names = ["Ada Lovelace", "Charles Babbage", "Analytical Engine"];
    expect(added[0]!.docs.map(doc => doc.pageContent)).toEqual(names);
    expect(added[0]!.options?.ids).toEqual(names.map(name => "kg-entity-" + sha256Hex(name.toLowerCase())));
    expect(added[0]!.docs.map(doc => doc.metadata)).toEqual(names.map(name => ({ entity: name, label: "ENTITY" })));
  });

  it("re-inserting the same chunks replaces entity documents instead of adding new ones", async () => {
    const { store, inner } = countingStore();
    const index = mod.createKnowledgeGraphIndex({ model: graphModel(), entityVectorStore: store });
    await index.insert(chunks);
    await index.insert(chunks);
    expect(await inner.similaritySearch("x", 10)).toHaveLength(3);
  });

  it("index retrieve finds an entity by meaning when the model names no matching entity", async () => {
    const { store } = countingStore();
    const model = graphModel(["Countess"]);
    const index = mod.createKnowledgeGraphIndex({ model, entityVectorStore: store });
    await index.insert(chunks);
    const docs = await index.retrieve(question);
    expect(docs[0]!.pageContent).toBe("Ada Lovelace -[WORKED_WITH]-> Charles Babbage");
    expect(docs[0]!.metadata).toEqual({ sourceIds: ["c1"], text: ["Ada Lovelace worked with Charles Babbage."] });
    expect(docs.map(doc => doc.pageContent)).toContain("Charles Babbage -[DESIGNED]-> Analytical Engine");
    expect(model.requests.map(prompt).filter(isRetrieval)).toHaveLength(1);
  });

  it("index retrieve with entityVectorStore rejects with the vector stage when the entity search fails", async () => {
    const { store, state } = countingStore();
    const index = mod.createKnowledgeGraphIndex({ model: graphModel(), entityVectorStore: store });
    await index.insert(chunks);
    state.failSearch = true;
    const failure = await index.retrieve(question).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(mod.KnowledgeGraphError);
    expect(failure).toMatchObject({ code: "store_failed", stage: "vector" });
    expect((failure as Error).message).not.toContain("secret-query-text");
  });
});

describe("sub-retrievers", () => {
  async function populated() {
    const { store: entityVectorStore, inner } = countingStore();
    const store = new mod.InMemoryKnowledgeGraphStore();
    const model = graphModel();
    const index = mod.createKnowledgeGraphIndex({ model, store, entityVectorStore });
    await index.insert(chunks);
    return { store, entityVectorStore, inner, model };
  }

  it("createVectorContextRetriever walks pathDepth edges from the nearest entities with no model call", async () => {
    const { store, entityVectorStore, model } = await populated();
    const before = model.requests.length;
    const retriever = mod.createVectorContextRetriever({ store, entityVectorStore, k: 1, pathDepth: 2 });
    const docs = await retriever.retrieve(question);
    expect(docs.map(doc => doc.pageContent)).toEqual([
      "Ada Lovelace -[WORKED_WITH]-> Charles Babbage",
      "Ada Lovelace -[WORKED_WITH]-> Charles Babbage\nCharles Babbage -[DESIGNED]-> Analytical Engine"
    ]);
    expect(docs.map(doc => doc.metadata)).toEqual([{ sourceIds: ["c1"] }, { sourceIds: ["c1", "c2"] }]);
    expect(model.requests.length).toBe(before);
  });

  it("the vector context retriever skips documents without an own entity field", async () => {
    const { store, entityVectorStore, inner } = await populated();
    await inner.addDocuments([{ id: "stray", pageContent: question, metadata: {} }]);
    const docs = await mod.createVectorContextRetriever({ store, entityVectorStore, k: 2 }).retrieve(question);
    expect(docs.map(doc => doc.pageContent)).toEqual(["Ada Lovelace -[WORKED_WITH]-> Charles Babbage"]);
  });

  it("the vector context retriever reads at most k hits and passes at most k names to the store", async () => {
    const seen: (readonly string[])[] = [];
    const store = {
      upsertTriplets: async (): Promise<void> => undefined,
      paths: async (names: readonly string[]) => { seen.push([...names]); return []; }
    } satisfies KnowledgeGraphStore;
    const hits: Doc[] = Array.from({ length: 50 }, (_, position) => ({ id: `e${position}`, pageContent: `Entity ${position}`, metadata: { entity: `Entity ${position}` } }));
    const entityVectorStore = { ...countingStore().store, similaritySearch: async (): Promise<Doc[]> => hits } as VectorStore;
    await mod.createVectorContextRetriever({ store, entityVectorStore, k: 3 }).retrieve(question);
    expect(seen).toEqual([["Entity 0", "Entity 1", "Entity 2"]]);
  });

  it("a composed retriever keeps the first doc's text as it is and appends only new text from a repeat", async () => {
    const shared = "Ada Lovelace -[WORKED_WITH]-> Charles Babbage";
    const first = { retrieve: async (): Promise<Doc[]> => [{ pageContent: shared, metadata: { sourceIds: ["c1", "c2"], text: ["same", "same"] } }] };
    const second = { retrieve: async (): Promise<Doc[]> => [{ pageContent: shared, metadata: { sourceIds: ["c2", "c3"], text: ["same", "other"] } }] };
    const docs = await mod.createKnowledgeGraphRetriever({ retrievers: [first, second] }).retrieve("q");
    expect(docs[0]!.metadata).toEqual({ sourceIds: ["c1", "c2", "c3"], text: ["same", "same", "other"] });
  });

  it("a composed retriever runs every sub-retriever and returns each walk once with merged sourceIds", async () => {
    const shared = "Ada Lovelace -[WORKED_WITH]-> Charles Babbage";
    const first = { retrieve: async (): Promise<Doc[]> => [{ pageContent: shared, metadata: { sourceIds: ["c1"] } }] };
    const second = {
      retrieve: async (): Promise<Doc[]> => [
        { pageContent: shared, metadata: { sourceIds: ["c2"] } },
        { pageContent: "Charles Babbage -[DESIGNED]-> Analytical Engine", metadata: { sourceIds: ["c2"] } }
      ]
    };
    const docs = await mod.createKnowledgeGraphRetriever({ retrievers: [first, second] }).retrieve("q");
    expect(docs).toHaveLength(2);
    expect(docs[0]!.pageContent).toBe(shared);
    expect(docs[0]!.id).toBe(sha256Hex(shared));
    expect(docs[0]!.metadata).toEqual({ sourceIds: ["c1", "c2"] });
    expect(docs[1]!.pageContent).toBe("Charles Babbage -[DESIGNED]-> Analytical Engine");
  });

  it("one failing sub-retriever is reported with its stage and the others still return", async () => {
    const failing = { retrieve: async (): Promise<Doc[]> => { throw new mod.KnowledgeGraphError("store_failed", "x", { stage: "vector" }); } };
    const working = { retrieve: async (): Promise<Doc[]> => [{ pageContent: "a -[R]-> b", metadata: { sourceIds: ["c1"] } }] };
    const throwing = { retrieve: (): Promise<Doc[]> => { throw new Error("secret-query-text"); } };
    const report = await mod.createKnowledgeGraphRetriever({ retrievers: [failing, working, throwing] }).retrieveWithReport("secret-query-text");
    expect(report.docs.map(doc => doc.pageContent)).toEqual(["a -[R]-> b"]);
    expect(report.failures).toHaveLength(2);
    expect(report.failures[0]).toMatchObject({ retriever: 0, error: { code: "store_failed", stage: "vector" } });
    expect(report.failures[1]).toMatchObject({ retriever: 2, error: { code: "retriever_failed" } });
    for (const failure of report.failures) expect(failure.error.message).not.toContain("secret-query-text");
  });

  it("a composed retriever rejects with the first failure when every sub-retriever fails, and with aborted when its signal aborts", async () => {
    const reject = (code: "store_failed" | "model_failed") => ({ retrieve: async (): Promise<Doc[]> => { throw new mod.KnowledgeGraphError(code, "x", { stage: "retrieve" }); } });
    const all = mod.createKnowledgeGraphRetriever({ retrievers: [reject("store_failed"), reject("model_failed")] });
    await expect(all.retrieve("q")).rejects.toMatchObject({ code: "store_failed", stage: "retrieve" });
    const hanging = { retrieve: (): Promise<Doc[]> => new Promise<Doc[]>(() => undefined) };
    const controller = new AbortController();
    const pending = mod.createKnowledgeGraphRetriever({ retrievers: [hanging] }).retrieve("q", { signal: controller.signal });
    const outcome = pending.then(() => undefined, (error: unknown) => error);
    controller.abort();
    expect(await outcome).toMatchObject({ code: "aborted", stage: "retrieve" });
  });
});

describe("compatibility and validation", () => {
  it("without entityVectorStore retrieve is unchanged, and the new options and factories refuse bad values", async () => {
    const model = graphModel(["Ada Lovelace"]);
    const index = mod.createKnowledgeGraphIndex({ model });
    await index.insert(chunks);
    const docs = await index.retrieve("Who did Ada work with?");
    expect(docs.map(doc => doc.pageContent)).toEqual(["Ada Lovelace -[WORKED_WITH]-> Charles Babbage"]);
    expect(model.requests.map(prompt).filter(isRetrieval)).toHaveLength(1);
    const code = { name: "KnowledgeGraphError", code: "invalid_option" };
    expect(() => mod.createKnowledgeGraphIndex({ model, entityVectorStore: {} as never })).toThrowError(expect.objectContaining(code));
    const { store: entityVectorStore } = countingStore();
    const store = new mod.InMemoryKnowledgeGraphStore();
    expect(() => mod.createVectorContextRetriever({ store, entityVectorStore, k: 0 })).toThrowError(expect.objectContaining(code));
    expect(() => mod.createKnowledgeGraphRetriever({ retrievers: [] })).toThrowError(expect.objectContaining(code));
  });
});
