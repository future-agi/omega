import { createOllamaEmbedder, InMemoryVectorStore, type RetrieverDocument } from "@omega/core";

/** A small help-centre corpus. */
export const corpus: RetrieverDocument[] = [
  { id: "cancel", pageContent: "Cancel a subscription at any time from Billing.", metadata: {} },
  { id: "refunds", pageContent: "Refunds are issued within 14 days of a return.", metadata: {} },
  { id: "password", pageContent: "Reset a password from Settings, then Security.", metadata: {} },
];

/** An embedder for a model pulled with `ollama pull nomic-embed-text`. */
export function localEmbedder(fetchImpl?: typeof fetch) {
  return createOllamaEmbedder({
    model: "nomic-embed-text", // (1) 768 numbers per text; adds the search_document / search_query prefixes
    baseUrl: "http://localhost:11434", // (2) the default; point it at another machine to share a GPU
    keepAlive: "10m", // (3) keep the model loaded between calls
    onFallback: (reason) => console.warn(reason), // (4) a failed call degrades to a keyword-style vector and says why
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
}

/** Index the corpus and search it, all on the local server. */
export async function main(fetchImpl?: typeof fetch) {
  const store = new InMemoryVectorStore({ embedder: localEmbedder(fetchImpl) });
  await store.addDocuments(corpus);
  const found = await store.similaritySearch("How do I get my money back?", 1);
  console.log(found.map((doc) => doc.id).join(", "));
  return found;
}
