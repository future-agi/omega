import {
  InMemoryVectorStore, createBM25Retriever, createQueryFusionRetriever, queryFusionStoreSource,
  type BatchMemoryEmbedder, type ModelProvider, type QueryFusionMode, type RetrieverDocument,
} from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** A help-centre corpus. The cancellation page never says "stop paying". */
export const corpus: RetrieverDocument[] = [
  { id: "plans", pageContent: "Compare plan pricing and change a plan.", metadata: {} },
  { id: "cancel", pageContent: "Cancel a subscription at any time from Billing.", metadata: {} },
  { id: "refunds", pageContent: "Refunds are issued within 14 days of a return.", metadata: {} },
  { id: "invoices", pageContent: "Download invoices from Billing every month.", metadata: {} },
  { id: "password", pageContent: "Reset a password from Settings, then Security.", metadata: {} },
];

/** One keyword source and one vector source over the same documents. */
export async function createSources(embedder: DocsEmbedder) {
  const keyword = createBM25Retriever(corpus, { k: 3 }); // (1) rank only: no scores
  const store = new InMemoryVectorStore({ embedder });
  await store.addDocuments(corpus);
  const vector = queryFusionStoreSource(store, { k: 3 }); // (2) cosine scores
  return [keyword, vector];
}

/** Fuse the lists of the question and its model-written variants. */
export function fusion(sources: Awaited<ReturnType<typeof createSources>>, model: ModelProvider, mode: QueryFusionMode) {
  return createQueryFusionRetriever({
    sources,
    provider: model,
    numQueries: 3, // (3) the question plus two variants: one model call
    mode, // (4) how the lists fuse
    k: 3, // (5) documents returned
  });
}

/** Run the question under two modes and print the queries and the ids found. */
export async function main(embedder: DocsEmbedder, model: ModelProvider) {
  const sources = await createSources(embedder);
  const question = "How do I stop paying every month?";
  const runs = {
    reciprocal_rank: await fusion(sources, model, "reciprocal_rank").retrieve(question),
    relative_score: await fusion(sources, model, "relative_score").retrieve(question),
  };
  for (const [mode, result] of Object.entries(runs)) {
    console.log(`${mode}: ${result.documents.map((hit) => hit.document.id).join(", ")} (${result.queries.length} queries, ${result.modelCalls} model call(s))`);
  }
  return runs;
}
