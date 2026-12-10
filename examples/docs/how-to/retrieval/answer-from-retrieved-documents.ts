import { createBM25Retriever, longContextReorder, type ModelProvider, type RetrieverDocument } from "@omega/core";
// Synthesize an answer, or a summary, from the retrieved documents.
import { summarizeDocuments, synthesizeResponse } from "@omega/core";

/** A help-centre corpus. Each page has an `id`, which the answer's citations map back to. */
export const corpus: RetrieverDocument[] = [
  { id: "refunds", pageContent: "Refunds are issued within 14 days of a return reaching the warehouse.", metadata: {} },
  { id: "e1047", pageContent: "Error E1047 means the card issuer declined the charge; try another card.", metadata: {} },
  { id: "shipping", pageContent: "Orders ship within two business days from the nearest warehouse.", metadata: {} },
  { id: "returns", pageContent: "Start a return from Orders, then Return item, within 30 days of delivery.", metadata: {} },
];

/** Retrieve, put the best documents at the edges, and answer with citations. */
export async function answer(model: ModelProvider, query: string) {
  const retrieved = await createBM25Retriever(corpus, { k: 3 }).invoke(query);
  const docs = longContextReorder(retrieved); // (1) the most relevant first and last
  return synthesizeResponse(query, docs, {
    model,
    mode: "compact", // (2) as many documents per call as fit
    maxInputTokens: 2_000, // (3) the most tokens one call's prompt may hold
    maxCalls: 4, // (4) a hard cap on model calls
    citations: true, // (5) number the documents and map [n] back to ids
  });
}

/** Summarize every page with map_reduce: a summary per pack of pages, then one combined summary. */
export async function summarize(model: ModelProvider) {
  return summarizeDocuments(corpus, {
    model,
    strategy: "map_reduce",
    maxInputTokens: 140, // about two pages per call, so the four pages need two summaries and a combine
    maxCalls: 8,
  });
}

/** Answer one query and summarize the corpus, printing what came back. */
export async function main(model: ModelProvider, query = "How long do refunds take after a return?") {
  const response = await answer(model, query);
  console.log(`answer: ${response.answer}`);
  console.log(`sources: ${response.sourceIds.join(", ")} (calls: ${response.calls})`);
  const digest = await summarize(model);
  console.log(`summary: ${digest.summary} (calls: ${digest.calls})`);
  return { response, digest };
}
