// Challenge 3 of "Answer questions over your documents": a second paraphrase. The question shares
// three words with the Remote work rule and none with the Travel rule it is about. Recall by words
// ranks Remote work first; recall by meaning ranks Travel first, and the agent quotes it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, createProviderFromModel, runAgent, type ModelProvider } from "@future-agi/omega-core";
import type { MemoryEmbedder } from "@future-agi/omega-memory";
import { ingestDocuments, openStore } from "../01-ingest.ts";
import { qaAgent, sourceOf, withSources } from "../02-ask.ts";
import { buildVectorStore, localEmbedder } from "../06-by-meaning.ts";

export const QUESTION = "Is a trip next week too late to reserve?";

/** Step 2's agent with a ranking of its own. */
export function byMeaningAgent(model: string) {
  return agent({
    id: "docs-qa",
    name: "Docs Q&A",
    instructions: qaAgent(model).spec.instructions,
    model,
    memory: { enabled: true, scopes: ["org"], topK: 3, retrieval: { mode: "hybrid" } } // (1)
  });
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  embedder: MemoryEmbedder = localEmbedder(),
  dir = mkdtempSync(join(tmpdir(), "document-qa-"))
) {
  const byWords = openStore(join(dir, "memory.json"));
  await ingestDocuments(byWords);
  const [first] = await byWords.search({ text: QUESTION, scopes: ["org"], orgId: "acme", limit: 1 });
  console.log(`by words, first: ${first === undefined ? "nothing" : sourceOf(first.record)}`);

  const store = await buildVectorStore(join(dir, "memory.db"), embedder); // (1)
  try {
    const result = await runAgent(byMeaningAgent(provider.id), QUESTION, { // (2)
      providers: [provider],
      memory: store,
      run: { orgId: "acme", userId: "employee-7" }
    });
    const { answer, sources } = withSources(result);
    console.log(`by meaning: ${answer} (${sources.join("; ")})`);
    return result;
  } finally {
    await store.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { embedderFromCommandLine, providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine(), embedderFromCommandLine());
}
