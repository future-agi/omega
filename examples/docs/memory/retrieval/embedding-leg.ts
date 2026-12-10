// The embedding leg adds cosine similarity to the lexical score, so a paraphrase that shares no word
// with the question is still found, and it is credited the same importance and recency as the rest.
import { InMemoryMemoryStore, type MemoryEmbedder } from "@omega/memory";

const TOPICS = [
  ["refund", "refunds", "money", "back", "reimburse"],
  ["approval", "approve", "sign", "signoff", "lead"]
];
const topicEmbedder: MemoryEmbedder = {
  id: "topics-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return TOPICS.map((topic) => words.filter((word) => topic.includes(word)).length);
  }
};

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const embedder of [null, topicEmbedder]) {
    const store = new InMemoryMemoryStore({ embedder, embeddingWeight: 6 }); // (1)
    const notes = [
      "Refund approval needs a manager.",
      "Money back requests need a sign off from the finance lead."
    ];
    for (const content of notes) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.8 });
    }
    const results = await store.search({
      text: "refund approval",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
    });
    const label = embedder === null ? "embedder: null" : "embedder: topics-v1";
    ranked[label] = results.map((result) => {
      const { embeddingCosine = "-", embeddingReadmissionDecay = "-" } = result.signals ?? {};
      const parts = `cosine=${embeddingCosine} readmitted=${embeddingReadmissionDecay}`; // (2)
      return `${result.score.toFixed(4)}  ${parts}  ${result.record.content}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
