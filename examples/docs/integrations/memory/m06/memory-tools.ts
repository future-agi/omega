// Framework-neutral memory tools: two functions any agent framework can call from its own tool
// definitions. The user id comes from your authentication, never from the model's arguments.
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";

export function memoryTools(store: MemoryStore, userId: string) {
  return {
    async remember(fact: string) {
      const note = { scope: "user" as const, ownerId: userId, tags: [], importance: 0.5 };
      const saved = await store.put({ ...note, content: fact }); // (1)
      return { stored: saved.id };
    },
    async recall(question: string) {
      const query = { text: question, scopes: ["user" as const], ownerId: userId, limit: 5 };
      const hits = await store.search(query); // (2)
      return hits.map((hit) => hit.record.content);
    }
  };
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const ana = memoryTools(store, "ana"); // (3)
  const ben = memoryTools(store, "ben");
  await ana.remember("Ana prefers dark mode in every app.");
  await ben.remember("Ben prefers light mode in every app.");
  const recalled = {
    ana: await ana.recall("Which mode do I prefer?"),
    ben: await ben.recall("Which mode do I prefer?")
  };
  console.log(recalled);
  return recalled;
}

if (process.argv[1] === import.meta.filename) await main();
