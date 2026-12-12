// Derived projections: the indexes beside the records stop answering for an erased record.
import { InMemoryMemoryStore, verifiablyDeleteMemory } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore({ lexical: true, writeGate: { redactPii: false } }); // (1)
  const remember = (content: string) =>
    store.put({ scope: "user", ownerId: "alice", content, tags: [], importance: 0.5 });
  const phone = await remember("Alice's phone number is +351 912 345 678.");
  await remember("Alice prefers phone calls after 6pm.");
  const ask = async () => {
    const hits = await store.search({ text: "phone number", scopes: ["user"], ownerId: "alice" });
    return hits.map((hit) => hit.record.content);
  };

  const before = await ask();
  await verifiablyDeleteMemory(store, phone.id);
  const after = await ask(); // (2)

  console.log(`before: ${JSON.stringify(before)}`);
  console.log(`after:  ${JSON.stringify(after)}`);
  return { before, after };
}

if (process.argv[1] === import.meta.filename) await main();
