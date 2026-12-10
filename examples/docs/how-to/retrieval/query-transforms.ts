import { InMemoryVectorStore, asRetriever, type BatchMemoryEmbedder, type ModelProvider, type RetrieverDocument } from "@omega/core";
// The query-transform retrievers come from the package root.
import {
  createHydeRetriever, createRewriteRetriever, createStepBackRetriever,
} from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** A help-centre corpus. The cancellation page never says "stop paying". */
export const corpus: RetrieverDocument[] = [
  { id: "plans", pageContent: "Compare plan pricing and change a plan.", metadata: {} },
  { id: "cancel", pageContent: "Cancel a subscription at any time from Billing.", metadata: {} },
  { id: "refunds", pageContent: "Refunds are issued within 14 days of a return.", metadata: {} },
  { id: "eu-refunds", pageContent: "In the EU, refunds follow the 14-day withdrawal right.", metadata: {} },
  { id: "password", pageContent: "Reset a password from Settings, then Security.", metadata: {} },
];

/** Index the corpus once; every retriever below searches this store. */
export async function createStore(embedder: DocsEmbedder) {
  const store = new InMemoryVectorStore({ embedder });
  await store.addDocuments(corpus);
  return store;
}

/** HyDE: search with a model-written answer passage instead of the short question. */
export function hyde(store: InMemoryVectorStore, model: ModelProvider) {
  return createHydeRetriever({
    vectorStore: store, // (1) the store's embedder embeds each passage
    provider: model,
    hypotheses: 2, // (2) one model call per passage
    k: 1, // (3) documents returned after the merge
  });
}

/** Step-back: also retrieve for a more general question, then fuse both lists. */
export function stepBack(store: InMemoryVectorStore, model: ModelProvider) {
  return createStepBackRetriever({ retriever: asRetriever(store, { k: 2 }), provider: model, k: 3 });
}

/** Rewrite: turn a follow-up into a standalone query, then retrieve once. */
export function rewrite(store: InMemoryVectorStore, model: ModelProvider) {
  return createRewriteRetriever({
    retriever: asRetriever(store, { k: 1 }),
    provider: model,
    template: "Earlier the user asked about refunds.\nRewrite as a standalone search query: {question}", // (1)
  });
}

/** Run each retriever once and print what the model generated and the ids it found. */
export async function main(embedder: DocsEmbedder, model: ModelProvider) {
  const store = await createStore(embedder);
  const runs = {
    hyde: await hyde(store, model).retrieve("How do I stop paying every month?"),
    "step-back": await stepBack(store, model).retrieve("Can I send it back from France?"),
    rewrite: await rewrite(store, model).retrieve("and in the EU?"),
  };
  for (const [name, result] of Object.entries(runs)) {
    console.log(`${name}: ${result.documents.map((doc) => doc.id).join(", ")} (${result.modelCalls} model call(s))`);
  }
  return runs;
}
