/// <reference lib="dom.iterable" />
import {
  createJinaReranker, createPineconeReranker, createVoyageReranker, HostedRerankError,
  type DocumentCompressor, type RetrieverDocument,
} from "@omega/core";

/** Candidate pages, for example from a vector search. */
export const candidates: RetrieverDocument[] = [
  { id: "plans", pageContent: "Compare plan pricing and change a plan.", metadata: {} },
  { id: "cancel", pageContent: "Cancel a subscription at any time from Billing.", metadata: {} },
  { id: "refunds", pageContent: "Refunds are issued within 14 days of a return.", metadata: {} },
];

/** Build one reranker per vendor. Each returns a `DocumentCompressor`. */
export function rerankers(apiKey: string, fetchImpl?: typeof fetch): Record<"voyage" | "jina" | "pinecone", DocumentCompressor> {
  return {
    voyage: createVoyageReranker({ apiKey, topN: 2, ...(fetchImpl ? { fetch: fetchImpl } : {}) }), // (1) Bearer key, rerank-2.5
    jina: createJinaReranker({ apiKey, topN: 2, ...(fetchImpl ? { fetch: fetchImpl } : {}) }),
    pinecone: createPineconeReranker({ apiKey, topN: 2, ...(fetchImpl ? { fetch: fetchImpl } : {}) }), // (2) Api-Key header
  };
}

/** Rerank the candidates with one vendor and print the ids with their scores. */
export async function main(apiKey: string, fetchImpl?: typeof fetch) {
  const query = "How do I stop paying every month?";
  for (const [name, reranker] of Object.entries(rerankers(apiKey, fetchImpl))) {
    try {
      const ranked = await reranker.compress(candidates, query);
      console.log(`${name}: ${ranked.map((doc) => `${doc.id} ${doc.metadata.relevanceScore}`).join(", ")}`);
    } catch (error) {
      if (!(error instanceof HostedRerankError)) throw error; // (3) provider, code and status only
      console.log(`${name}: failed (${error.code})`);
    }
  }
}
