import {
  InMemoryVectorStore, asRetriever, createBM25Retriever, createEnsembleRetriever,
  type BatchMemoryEmbedder, type ModelProvider,
} from "@omega/core";
// The functions come from the @omega/core package root.
import { addChunkHeaders, contextualizeChunks } from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** Two sources, already split. The report's chunk never names the company. */
export const documents = [
  { pageContent: "Office plants need water twice a week.", metadata: { title: "Office guide", h1: "Plants" } },
  { pageContent: "Zephyrco quarterly report.\n\nRevenue grew by 3% over the previous quarter.", metadata: { title: "Zephyrco Q2 report", h1: "Results" } },
];
export const chunks = [
  { id: "plants", documentIndex: 0, pageContent: "Office plants need water twice a week.", metadata: { title: "Office guide", h1: "Plants" } },
  { id: "revenue", documentIndex: 1, pageContent: "Revenue grew by 3% over the previous quarter.", metadata: { title: "Zephyrco Q2 report", h1: "Results" } },
];

/** A free header from the metadata: no model call. */
export function headersOnly() {
  return addChunkHeaders(chunks); // (1) "Document: <title>" and "Section: <h1> > <h2>"
}

/** One model call per chunk writes a short context that places the chunk in its document. */
export async function withContext(model: ModelProvider) {
  return await contextualizeChunks({
    provider: model,
    documents,
    chunks,
    concurrency: 2, // (1) calls in flight at once
    maxCalls: chunks.length, // (2) checked before the first call
    mode: "prepend", // (3) context and chunk go into pageContent
  });
}

/** Index the same chunks twice: BM25 for keywords, a vector store for meaning, fused by rank. */
export async function main(embedder: DocsEmbedder, model: ModelProvider) {
  const contextual = await withContext(model);
  const store = new InMemoryVectorStore({ embedder });
  await store.addDocuments(contextual); // (1) contextual embeddings
  const bm25 = createBM25Retriever(contextual, { k: 1 }); // (2) contextual BM25
  const ensemble = createEnsembleRetriever([bm25, asRetriever(store, { k: 1 })]);
  const rawBm25 = createBM25Retriever(chunks.map(({ id, pageContent }) => ({ id, pageContent, metadata: {} })), { k: 1 });
  const raw = await rawBm25.invoke("zephyrco");
  const fused = await ensemble.invoke("zephyrco");
  console.log(`raw BM25: ${raw[0]?.id}`);
  console.log(`contextual ensemble: ${fused[0]?.id}`);
  return { contextual, raw, fused };
}
