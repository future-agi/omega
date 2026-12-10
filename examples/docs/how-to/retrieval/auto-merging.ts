import { InMemoryVectorStore, type BatchMemoryEmbedder, type Doc } from "@omega/core";
// The retriever comes from the @omega/core package root.
import { createAutoMergingRetriever } from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** One long guide: two sections of four sentences each. */
export const guide: Doc = {
  id: "guide",
  pageContent: [
    "Returns are free within 30 days.\nRefund goes to the original card.\nRefund takes 5 days to arrive.\nKeep the receipt.",
    "Standard shipping takes 3 days.\nExpress shipping takes 1 day.\nWe ship to 40 countries.\nTracking is sent by email.",
  ].join("\n\n"),
  metadata: { source: "help-centre" },
};

/** Split on blank lines for the middle level and on line breaks for the smallest, so the levels are readable. */
export function splitByLines(text: string, size: number): string[] {
  return text.split(size >= 100 ? "\n\n\n" : size >= 50 ? "\n\n" : "\n").filter((part) => part.length > 0);
}

/** Index the guide in three levels and return a retriever that searches `k` sentences. */
export async function createRetriever(embedder: DocsEmbedder, k: number) {
  const retriever = createAutoMergingRetriever({
    vectorStore: new InMemoryVectorStore({ embedder }),
    chunkSizes: [200, 80, 30], // (1) whole guide, section, sentence
    splitter: splitByLines,
    mergeRatio: 0.5, // (2) merge when more than half of a section matches
    k, // (3) sentences searched
  });
  await retriever.addDocuments([guide]);
  return retriever;
}

/** Ask one question that matches most of a section and one that matches a single sentence. */
export async function main(embedder: DocsEmbedder) {
  const many = await (await createRetriever(embedder, 3)).invoke("How do refunds work?");
  const one = await (await createRetriever(embedder, 1)).invoke("Is there express shipping?");
  for (const [name, docs] of [["many", many], ["one", one]] as const) {
    console.log(`${name}: ${docs.map((doc) => `${doc.metadata.merged ? "section" : "sentence"} of ${doc.pageContent.split("\n").length}`).join(", ")}`);
  }
  return { many, one };
}
