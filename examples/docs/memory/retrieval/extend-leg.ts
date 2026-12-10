// A fifth leg without editing the store: ask for the whole admitted set with a negative minScore,
// add your own term, then drop what still scores nothing.
import { InMemoryMemoryStore, type MemoryQuery } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const notes = [
    "Deploy freezes apply from December 20 to January 3.",
    "The staging cluster restarts nightly.",
    "Release notes are drafted by the docs team."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const query: MemoryQuery = {
    text: "can I ship on christmas eve",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off" }
  };
  const floorZero = await store.search(query); // (1)
  const everything = await store.search({
    ...query,
    retrieval: { ...query.retrieval, minScore: -1 } // (2)
  });

  const priority = (content: string) => (content.includes("freeze") ? 5 : 0); // (3)
  const reranked = everything
    .map((result) => ({ ...result, score: result.score + priority(result.record.content) }))
    .filter((result) => result.score > 0)
    .sort((a, b) => b.score - a.score);
  console.log(`minScore 0: ${floorZero.length} results; minScore -1: ${everything.length} results`);
  for (const result of reranked) {
    console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  }
  return { floorZero, everything, reranked };
}

if (process.argv[1] === import.meta.filename) await main();
