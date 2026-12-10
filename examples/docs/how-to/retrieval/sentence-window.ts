// How-to "Sentence-window retrieval" (docs/public-docs/how-to/retrieval/sentence-window-retrieval.md).
// Each `### Step` of the page includes one range, in page order. The module comes from
// the @omega/core package root.
import { fileURLToPath } from "node:url";
import { InMemoryVectorStore, type BatchMemoryEmbedder, type Doc } from "@omega/core";
import {
  createSentenceWindowRetriever,
  splitSentenceWindows
} from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

export const report: Doc = {
  id: "outage",
  pageContent: "The API went down at 09:00. Alerts fired within a minute. "
    + "The cause was an expired certificate. The team renewed it by 09:40. A review is set for Friday.",
  metadata: { source: "incident-report" }
};

// Step 1: split the report into sentences, each carrying the two sentences around it.
export function sentences() {
  return splitSentenceWindows([report], { windowSize: 1 }); // (1)
}

// Step 2: index the sentences and search them. A match comes back as its window.
export async function main(embedder: DocsEmbedder) {
  const retriever = createSentenceWindowRetriever({
    vectorStore: new InMemoryVectorStore({ embedder }), // (1)
    windowSize: 1,
    k: 1
  });
  await retriever.addDocuments([report]);
  const [match] = await retriever.invoke("what caused the outage?");
  console.log(`answer from: ${match!.pageContent}`);
  return match;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // A stand-in embedder: text about a cause points one way, everything else the other.
  await main({
    dimensions: 2,
    embedBatch: async (texts: readonly string[]) => texts.map((text) => (text.includes("cause") ? [1, 0] : [0, 1]))
  });
}
