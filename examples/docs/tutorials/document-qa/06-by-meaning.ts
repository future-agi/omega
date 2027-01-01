// Tutorial "Answer questions over your documents", step 6: recall by meaning. The same three
// documents go into a SQLite store with an embedder, so a question that shares no word with them
// still finds the passage it means, and the explanation shows the vector term of each score.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenAIEmbedder, createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { SqliteVectorMemoryStore, type MemoryEmbedder } from "@future-agi/omega-memory";
import { ingestDocuments, openStore } from "./01-ingest.ts";
import { ask, withSources } from "./02-ask.ts";
import { explainAnswer, printExplanation } from "./03-explain.ts";

export function localEmbedder(baseUrl = "http://localhost:11434/v1") {
  return createOpenAIEmbedder({
    baseUrl, // (1)
    model: "nomic-embed-text", // (2)
    onFallback: (reason) => console.warn(`No embeddings, so recall matched words only: ${reason}`) // (3)
  });
}

export async function buildVectorStore(file: string, embedder: MemoryEmbedder) {
  const store = await SqliteVectorMemoryStore.open(file, { embedder, lexical: true }); // (4)
  await ingestDocuments(store); // (5)
  await store.indexVectors(); // (6)
  return store;
}

export const QUESTION = "Where do I get online in Norway?";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  embedder: MemoryEmbedder = localEmbedder(),
  dir = mkdtempSync(join(tmpdir(), "document-qa-"))
) {
  const byWords = openStore(join(dir, "memory.json"));
  await ingestDocuments(byWords);
  const missed = await byWords.search({ text: QUESTION, scopes: ["org"], orgId: "acme", limit: 3 });
  console.log(`Q: ${QUESTION}`);
  console.log(`by words: ${missed.length} chunk(s)`); // (1)

  const store = await buildVectorStore(join(dir, "memory.db"), embedder);
  try {
    const explanation = await explainAnswer(store, QUESTION);
    await printExplanation(store, explanation); // (2)
    const result = await ask(store, provider, QUESTION); // (3)
    const { answer, sources } = withSources(result);
    console.log(`A: ${answer}`);
    sources.forEach((source, index) => console.log(`[${index + 1}] ${source}`));
    return { result, explanation, missed, records: await store.list() };
  } finally {
    await store.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { embedderFromCommandLine, providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine(), embedderFromCommandLine());
}
