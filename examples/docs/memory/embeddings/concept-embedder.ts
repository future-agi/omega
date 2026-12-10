// A complete embedder, written by hand: one dimension per concept in a synonym table. The store
// adds its cosine to the lexical score, so a question that shares no word with a record finds it.
import { InMemoryMemoryStore, type MemoryEmbedder } from "@omega/memory";

const CONCEPTS = [
  ["invoice", "invoices", "bill", "bills"],
  ["signature", "sign", "signs", "signed", "approval"],
  ["large", "big", "above", "over"],
  ["espresso", "coffee", "machine"]
];

export const conceptEmbedder: MemoryEmbedder = {
  id: "concept-v1", // (1)
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return CONCEPTS.map((synonyms) => words.filter((w) => synonyms.includes(w)).length); // (2)
  }
};

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const embedder of [null, conceptEmbedder]) {
    const store = new InMemoryMemoryStore({ embedder }); // (3)
    const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.6 };
    await store.put({ ...acme, content: "Invoices above 50,000 USD need a second signature." });
    await store.put({ ...acme, content: "The office espresso machine is descaled every March." });
    const hits = await store.search({
      text: "who must sign the big bills",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off" },
      limit: 3
    });
    const label = embedder === null ? "no embedder" : "concept-v1";
    ranked[label] = hits.map((hit) => `${hit.score.toFixed(2)}  ${hit.record.content}`);
    console.log(`${label}:\n  ${ranked[label].join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
