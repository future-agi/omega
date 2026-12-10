import { readFileSync } from "node:fs";
import {
  asRetriever, createBM25Retriever, createServiceAccountTokenSource, createVertexEmbedder, InMemoryVectorStore,
  type BatchMemoryEmbedder, type ModelProvider, type RetrieverDocument, type ServiceAccount,
} from "@omega/core";
// The router comes from the @omega/core package root.
import {
  createRouterRetriever, embeddingSelector, llmSelector, type QueryRoute,
} from "@omega/core";

/** The embedder surface a vector store and the embedding selector read. */
export type RouterEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** Three sources a support assistant can search. */
export const sources: Record<"docs" | "tickets" | "billing", RetrieverDocument[]> = {
  docs: [
    { id: "rotate-key", pageContent: "Rotate an API key from Settings, then Keys.", metadata: {} },
    { id: "install", pageContent: "Install the CLI and configure your workspace.", metadata: {} },
  ],
  tickets: [
    { id: "T-981", pageContent: "Crash on upload: the app errors with a timeout after 30 seconds.", metadata: {} },
    { id: "T-990", pageContent: "Bug: the export button errors on large reports.", metadata: {} },
  ],
  billing: [
    { id: "refunds", pageContent: "Refunds for an invoice charge are issued within 14 days.", metadata: {} },
    { id: "plan-change", pageContent: "After a plan change, the new price is charged on the next invoice.", metadata: {} },
  ],
};

/** One route per source: a name, a description the selector reads, and the source's own retriever. */
export async function createRoutes(embedder: RouterEmbedder): Promise<QueryRoute[]> {
  const vector = async (docs: RetrieverDocument[]) => {
    const store = new InMemoryVectorStore({ embedder });
    await store.addDocuments(docs);
    return asRetriever(store, { k: 1 });
  };
  return [
    { name: "docs", description: "Product documentation: install, configure and setup guides, API key rotation.",
      retriever: createBM25Retriever(sources.docs, { k: 1 }) }, // (1)
    { name: "tickets", description: "Support tickets: bug reports, crash and error reports, timeouts.",
      retriever: await vector(sources.tickets) },
    { name: "billing", description: "Billing: invoices, refunds, charges and plan prices.",
      retriever: await vector(sources.billing) },
  ];
}

/** Route by meaning: the closest route description wins. */
export function routeByMeaning(routes: QueryRoute[], embedder: RouterEmbedder) {
  return createRouterRetriever({
    routes,
    selector: embeddingSelector({ embedder, minScore: 0.3 }), // (1)
    fallback: "docs", // (2)
  });
}

/** Route with a model, which may pick two sources for one question. */
export function routeWithModel(routes: QueryRoute[], provider: ModelProvider) {
  return createRouterRetriever({
    routes,
    selector: llmSelector({ provider }), // (1)
    multi: { maxRoutes: 2 }, // (2)
    fallback: "docs",
  });
}

/** Route each question by meaning and print where it went and what came back. */
export async function main(
  embedder: RouterEmbedder,
  questions = [
    "How do I rotate my API key?",
    "The upload fails with a timeout error",
    "Why was I charged twice on my invoice?",
    "What's the weather like?",
  ],
) {
  const router = routeByMeaning(await createRoutes(embedder), embedder);
  for (const question of questions) {
    const decision = await router.route(question);
    const docs = await router.invoke(question);
    const routeNames = decision.routes.map((route) => route.name).join(", ");
    console.log(`${question} -> ${routeNames}${decision.fallback ? " (fallback)" : ""}: ${docs.map((doc) => doc.id).join(", ")}`);
  }
  return router;
}

/** Build a Vertex AI embedder from a service-account key file, for a run outside the tests. */
export function vertexEmbedder(keyFile = "/path/to/key.json", project = "my-gcp-project") {
  const serviceAccount = JSON.parse(readFileSync(keyFile, "utf8")) as ServiceAccount;
  const getToken = createServiceAccountTokenSource(serviceAccount);
  return createVertexEmbedder({ project, getToken });
}

if (process.argv[1] === import.meta.filename) {
  await main(vertexEmbedder(process.argv[2], process.argv[3]));
}
