// A tool the model calls to search memory on demand. It searches with the run's own identity, so
// the store's fail-closed tenant rule decides what the model may read.
import { agent, InMemoryMemoryStore, runAgent, tool } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const preference = (ownerId: string, content: string) =>
    memory.put({ scope: "user", ownerId, kind: "preference", content, tags: [], importance: 0.8 });
  await preference("ada", "Ada prefers aisle seats.");
  await preference("bob", "Bob prefers window seats."); // (1)

  const searchMemory = tool({
    name: "search_memory",
    description: "Search what you know about the signed-in user.",
    inputSchema: { query: "string" },
    execute: async ({ query }: { query: string }, context) => {
      if (context.userId === undefined) return { ok: false, error: "No signed-in user." };
      const hits = await memory.search({
        text: query,
        scopes: ["user", "session"],
        ownerId: context.userId, // (2)
        sessionId: context.sessionId,
        limit: 3
      });
      return { ok: true, facts: hits.map((hit) => hit.record.content) };
    }
  });
  const concierge = agent({
    name: "Concierge",
    instructions: "Look up the user's preferences with search_memory before you answer.",
    model: "openai:gpt-4o-mini",
    tools: [searchMemory] // (3)
  });

  return runAgent(concierge, "Which seats do I prefer?", {
    run: { userId: "ada", sessionId: "friday" }
  });
}

if (process.argv[1] === import.meta.filename) await main();
