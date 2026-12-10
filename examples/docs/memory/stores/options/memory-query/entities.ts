// MemoryQuery.entities: extra entity names for hybrid scoring. A record that carries one earns the
// entity weight; entities never filter.
import { InMemoryMemoryStore } from "@omega/memory";

const FACTS = ["Ada Lovelace joined the Oslo office.", "Grace Hopper joined the Oslo office."];

export async function main() {
  const store = new InMemoryMemoryStore();
  for (const content of FACTS) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const ask = async (entities?: string[]) => {
    const hits = await store.search({
      text: "Who joined the office?",
      scopes: ["global"],
      retrieval: { mode: "hybrid" }, // (1)
      ...(entities ? { entities } : {})
    });
    return hits.map((hit) => `${hit.score.toFixed(2)} ${hit.record.content}`);
  };
  return { plain: await ask(), grace: await ask(["Grace Hopper"]) }; // (2)
}

if (process.argv[1] === import.meta.filename) await main();
