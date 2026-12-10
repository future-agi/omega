// `rankFusion`: order results by each leg's positions (RRF) or normalised scores (linear) instead of
// adding the legs' scores.
import {
  InMemoryMemoryStore,
  type MemoryEmbedder,
  type MemoryRetrievalPolicy
} from "@omega/memory";

const TOPICS = [
  ["refund", "refunds", "money", "back"],
  ["approval", "approve", "sign", "lead"],
  ["email", "emails", "template"]
];
const topicEmbedder: MemoryEmbedder = {
  id: "topics-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return TOPICS.map((topic) => words.filter((word) => topic.includes(word)).length);
  }
};

export async function main() {
  const store = new InMemoryMemoryStore({ embedder: topicEmbedder });
  const notes = [
    "Refund approval needs a manager.",
    "Refund emails use the billing template.",
    "Money back requests need a sign off from the finance lead.",
    "Refund disputes are rare."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const ranked: Record<string, string[]> = {};
  for (const rankFusion of [false, "rrf", "linear"] as const) {
    const retrieval: MemoryRetrievalPolicy = { mode: "hybrid", strategy: "off", rankFusion }; // (1)
    const results = await store.search({ text: "refund approval", scopes: ["workspace"],
      workspaceId: "acme", retrieval });
    const label = `rankFusion: ${rankFusion}`;
    ranked[label] = results.map((result) => `${result.score.toFixed(4)}  ${result.record.content}`);
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
