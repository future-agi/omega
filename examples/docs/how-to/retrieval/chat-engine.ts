import {
  InMemoryThreadStore, InMemoryVectorStore, asRetriever, createRetrievalChatEngine,
  type BatchMemoryEmbedder, type ModelProvider, type RetrieverDocument,
} from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** A small product catalog. */
export const corpus: RetrieverDocument[] = [
  { id: "aurora", pageContent: "The Aurora camera costs fifty dollars.", metadata: { page: "cameras" } },
  { id: "nimbus", pageContent: "The Nimbus lens ships in blue.", metadata: { page: "lenses" } },
  { id: "returns", pageContent: "Returns are accepted within 14 days.", metadata: { page: "returns" } },
];

/** Index the catalog and build an engine that keeps its conversation in a thread store. */
export async function createEngine(embedder: DocsEmbedder, model: ModelProvider) {
  const store = new InMemoryVectorStore({ embedder });
  await store.addDocuments(corpus);
  return createRetrievalChatEngine({
    retriever: asRetriever(store, { k: 1 }), // (1) retrieve one document per turn
    provider: model,
    mode: "condense-plus-context", // (2) rephrase a follow-up with the history
    threadStore: new InMemoryThreadStore(), // (3) keep the turns
    threadId: "catalog",
    maxHistoryMessages: 10,
  });
}

/** Ask a question, then a follow-up that only makes sense with the first turn, and print both answers. */
export async function main(embedder: DocsEmbedder, model: ModelProvider) {
  const engine = await createEngine(embedder, model);
  const first = await engine.chat("How much is the Aurora camera?");
  const second = await engine.chat("And what colour does its lens come in?");
  for (const turn of [first, second]) {
    console.log(`${turn.answer} (searched: ${turn.standaloneQuestion}; sources: ${turn.sources.map((source) => source.id).join(", ")})`);
  }
  return { first, second, history: await engine.history() };
}
