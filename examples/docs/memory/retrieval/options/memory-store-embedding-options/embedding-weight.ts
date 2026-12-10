// `embedder` turns the embedding leg on; `embeddingWeight` sets how much its cosine is worth.
import { InMemoryMemoryStore, type MemoryEmbedder } from "@omega/memory";

const TOPICS = [["refund", "money", "back"], ["approval", "sign", "lead"], ["email", "template"]];
const topicEmbedder: MemoryEmbedder = {
  id: "topics-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return TOPICS.map((topic) => words.filter((word) => topic.includes(word)).length);
  }
};

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const embeddingWeight of [120, 1]) {
    const store = new InMemoryMemoryStore({ embedder: topicEmbedder, embeddingWeight }); // (1)
    const notes = [
      "Refund approval needs a manager.",
      "Refund emails use the billing template.",
      "Money back requests need a sign off from the finance lead."
    ];
    for (const content of notes) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.5 });
    }
    const results = await store.search({
      text: "refund approval",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off" }
    });
    const label = `embeddingWeight: ${embeddingWeight}`;
    ranked[label] = results.map((result) => `${result.score.toFixed(2)}  ${result.record.content}`);
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
