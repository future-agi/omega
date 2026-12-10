// The ready-made memory tools: memoryTools({ store }) gives an agent memory_remember, which saves a
// fact for the signed-in user and checks the store before it says so, and memory_search.
import { agent, FileMemoryStore, memoryTools, runAgent } from "@omega/core";

export async function main(storePath = ".omega/memory.json") {
  const memory = new FileMemoryStore(storePath);
  const concierge = agent({
    name: "Concierge",
    instructions: "Save lasting preferences with memory_remember. Look them up with memory_search.",
    model: "openai:gpt-4o-mini",
    tools: memoryTools({ store: memory }) // (1)
  });

  const monday = await runAgent(concierge, "Remember that I prefer aisle seats.", {
    memory,
    run: { userId: "ada", sessionId: "monday" } // (2)
  });
  const friday = await runAgent(concierge, "Which seats do I prefer?", {
    memory,
    run: { userId: "ada", sessionId: "friday" }
  });
  return { monday, friday };
}

if (process.argv[1] === import.meta.filename) await main();
