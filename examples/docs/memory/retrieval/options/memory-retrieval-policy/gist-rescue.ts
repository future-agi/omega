// `gistRescue`: a record whose gist matches the query is spliced in behind rank 1, even when its
// wording ranked it below the cutoff. `gistAnchors` and `gistMargin` bound the rescue.
import { InMemoryMemoryStore, type MemoryEmbedder, type MemoryRetrievalPolicy } from "@omega/memory";

const TOPICS = [
  ["kayak", "boat", "canoe"],
  ["color", "blue", "red", "green"],
  ["choose", "chose", "bought"]
];
const topicEmbedder: MemoryEmbedder = {
  id: "topics-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return TOPICS.map((topic) => words.filter((word) => topic.includes(word)).length);
  }
};

const runs: [string, boolean, MemoryRetrievalPolicy][] = [
  ["gistRescue: false", true, {}],
  ["gistRescue: true", true, { gistRescue: true }],
  ["gistRescue: true, gistAnchors: 2", true, { gistRescue: true, gistAnchors: 2 }], // (1)
  ["no authored gist, gistRescue: true", false, { gistRescue: true }],
  ["no authored gist, gistMargin: true", false, { gistRescue: true, gistMargin: true }] // (2)
];

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const [label, authored, policy] of runs) {
    const store = new InMemoryMemoryStore({ embedder: topicEmbedder, embeddingWeight: 1 });
    const scope = { scope: "workspace", workspaceId: "acme", importance: 0.5 } as const;
    await store.put({ ...scope, tags: [], content: "Kayak trips start at the north dock." });
    await store.put({ ...scope, tags: [], content: "The kayak rental desk opens at nine." });
    await store.put({ ...scope, tags: [], content: "Kayak paddles are stored in shed B." });
    await store.put({ ...scope, tags: [],
      content: "Lee: yeah, in the end we went with the one Sam liked.",
      ...(authored ? { metadata: { gist: "Lee Sam bought blue kayak" } } : {}) }); // (1)
    const results = await store.search({
      text: "which kayak color did we choose",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", gistCutoff: 2, ...policy } // (2)
    });
    ranked[label] = results.map((result) => {
      return `${result.record.content}${result.gist ? `  (gist ${result.gist.gistScore.toFixed(2)})` : ""}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
