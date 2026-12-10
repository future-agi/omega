// MemoryStoreEmbeddingOptions.selector: the answer-time selector, a model call that picks the
// results from a deeper pool. It runs only when a search also sets retrieval.answerTimeSelection.
import { InMemoryMemoryStore, type MemorySelector } from "@omega/memory";

export async function main() {
  const calls: number[] = [];
  const selector: MemorySelector = {
    id: "my-selector",
    select: async (request) => {
      calls.push(request.candidates.length);
      return { text: "m2" }; // (1)
    }
  };
  const store = new InMemoryMemoryStore({ selector });
  for (const content of ["Gate B12 boards at 07:10.", "Gate B12 moved to B14 today."]) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const query = { text: "gate B12", scopes: ["global" as const], limit: 1 };
  const plain = await store.search(query); // (2)
  const opted = { ...query, retrieval: { answerTimeSelection: true } };
  const selected = await store.search(opted); // (3)
  const contents = (hits: typeof plain) => hits.map((hit) => hit.record.content);
  return { calls, plain: contents(plain), selected: contents(selected) };
}

if (process.argv[1] === import.meta.filename) await main();
