import { readFileSync } from "node:fs";
import {
  asRetriever, createBM25Retriever, createContextualCompressionRetriever, createEnsembleRetriever,
  createRerankCompressor, createServiceAccountTokenSource, createVertexEmbedder,
  InMemoryVectorStore, type BatchMemoryEmbedder, type Retriever, type RetrieverDocument,
  type ServiceAccount,
} from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type HybridEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
/** A cross-document scorer: one finite score per document, in input order; higher is better. */
export type RerankScore = (query: string, docs: RetrieverDocument[]) => Promise<number[]>;

/** A help-centre corpus: one page names an error code, the others use their own words. */
export const corpus: RetrieverDocument[] = [
  { id: "refunds", pageContent: "Refunds are issued within 14 days of a return.", metadata: {} },
  { id: "password", pageContent: "Reset my password from Settings, then Security.", metadata: {} },
  { id: "shipping", pageContent: "Orders ship within two business days.", metadata: {} },
  { id: "cancel", pageContent: "Cancel a subscription at any time from Billing.", metadata: {} },
  { id: "e1047", pageContent: "Error E1047: the card issuer declined a charge.", metadata: {} },
];

/** Build a keyword retriever and a vector retriever over the same documents. */
export async function createRetrievers(embedder: HybridEmbedder, k = 2) {
  const keyword = createBM25Retriever(corpus, { k }); // (1)
  const store = new InMemoryVectorStore({ embedder }); // (2)
  await store.addDocuments(corpus);
  const vector = asRetriever(store, { k });
  return { keyword, vector };
}

/** Fuse the two ranked lists with weighted reciprocal rank fusion. */
export function fuse(keyword: Retriever, vector: Retriever, weights = [0.5, 0.5]): Retriever {
  return createEnsembleRetriever([keyword, vector], {
    weights, // (1) one weight per retriever, in the same order
    c: 60, // (2) the rank offset; 60 is the default
  });
}

/** Rerank the fused candidates with a scorer that reads the query and each document. */
export function rerank(hybrid: Retriever, score: RerankScore): Retriever {
  return createContextualCompressionRetriever({
    baseRetriever: hybrid,
    compressor: createRerankCompressor({ score, topN: 2 }), // (1)
  });
}

/** Search one query each way and print the ids each retriever returns, best first. */
export async function main(
  embedder: HybridEmbedder,
  query = "Can I get my money back after error E1047?",
) {
  const { keyword, vector } = await createRetrievers(embedder);
  const hybrid = fuse(keyword, vector);
  const results = {
    keyword: await keyword.invoke(query),
    vector: await vector.invoke(query),
    hybrid: await hybrid.invoke(query),
  };
  for (const [name, docs] of Object.entries(results)) {
    console.log(`${name}: ${docs.map((doc) => doc.id).join(", ")}`);
  }
  return { ...results, hybridRetriever: hybrid };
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
