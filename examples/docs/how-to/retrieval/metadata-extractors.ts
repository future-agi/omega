import {
  InMemoryRecordManager, InMemoryVectorStore, indexDocuments,
  type BatchMemoryEmbedder, type Doc, type ModelProvider,
} from "@omega/core";
// The functions come from the package root.
import {
  extractMetadata, keywordExtractor, schemaExtractor, titleExtractor,
} from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** Chunks from two help-centre pages. Only `source` is set; the rest is extracted. */
export const chunks: Doc[] = [
  { id: "billing-1", pageContent: "Pro plan: cancel a subscription at any time from Billing.", metadata: { source: "billing.md" } },
  { id: "billing-2", pageContent: "Pro plan: refunds are issued within 14 days.", metadata: { source: "billing.md" } },
  { id: "free-1", pageContent: "Free plan: reset a password from Settings, then Security.", metadata: { source: "free.md" } },
];

/** Ask the model for a title per page, keywords per chunk, and a validated `plan` field. */
export async function enrich(model: ModelProvider) {
  return await extractMetadata(chunks, {
    model,
    extractors: [
      titleExtractor({ nodes: 2 }), // (1) one call per source, from its first two chunks
      keywordExtractor({ keywords: 3 }), // (2) one call per chunk
      schemaExtractor({ // (3) custom fields, validated before they are written
        schema: { type: "object", properties: { plan: { type: "string", enum: ["Free", "Pro"] } }, required: ["plan"] },
      }),
    ],
    concurrency: 2,
    maxCalls: 10,
  });
}

/** Index the enriched chunks, then search only the Pro plan's chunks. */
export async function main(embedder: DocsEmbedder, model: ModelProvider) {
  const { docs, calls, failures } = await enrich(model);
  const store = new InMemoryVectorStore({ embedder });
  await indexDocuments(docs, new InMemoryRecordManager({ namespace: "help-centre" }), store);
  const pro = await store.similaritySearch("how do I get my money back", 2, { plan: "Pro" });
  for (const doc of docs) console.log(`${doc.id}: ${doc.metadata.document_title} | ${String(doc.metadata.excerpt_keywords)} | ${doc.metadata.plan}`);
  // indexDocuments assigns content-hash ids, so name each result by its first keyword.
  const firstKeywords = pro.map((doc) => (doc.metadata.excerpt_keywords as string[])[0]);
  console.log(`Pro results: ${firstKeywords.join(", ")} (${calls} model calls, ${failures.length} failures)`);
  return { docs, pro, calls, failures };
}
