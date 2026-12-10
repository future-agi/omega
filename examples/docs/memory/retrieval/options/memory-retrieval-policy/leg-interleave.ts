// `legInterleave`: keep the additive order's first result, and give every second slot below it to the
// embedding leg's own order. The pure function it uses, `interleaveRankings`, is exported too.
import { InMemoryMemoryStore, interleaveRankings, type MemoryEmbedder } from "@omega/memory";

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
  // A small embedding weight, so the keyword leg decides the additive order.
  const store = new InMemoryMemoryStore({ embedder: topicEmbedder, embeddingWeight: 1 });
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
  const order = async (legInterleave: boolean) => {
    const results = await store.search({
      text: "refund approval",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", legInterleave } // (1)
    });
    return results.map((result) => result.record.content);
  };
  const search = { off: await order(false), on: await order(true) };

  const lexical = ["a", "b", "c", "d"];
  const embedding = ["d", "c", "b", "a"];
  const interleaved = interleaveRankings(lexical, embedding, (id) => id); // (2)
  console.log(`store search, off: ${search.off.join(" | ")}`);
  console.log(`store search, on:  ${search.on.join(" | ")}`);
  console.log(`interleaveRankings: ${interleaved.join(" ")}`);
  return { search, interleaved };
}

if (process.argv[1] === import.meta.filename) await main();
