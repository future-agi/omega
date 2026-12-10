// Move memory from Letta: core memory blocks. Each block becomes a store block, and the agent's memory
// policy pins the blocks into every run's system prompt, before any recalled records.
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const human = await memory.createBlock({ // (1)
    label: "human",
    content: "The human's name is Chad. They like vibe coding.",
    scope: "user",
    ownerId: "chad", // (2)
    limit: 2000
  });
  const persona = await memory.createBlock({
    label: "persona",
    content: "My name is Sam, a helpful assistant.",
    scope: "agent",
    readOnly: true // (3)
  });

  const sam = agent({
    name: "Sam",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [],
    memory: { enabled: true, scopes: ["session"], sharedBlockIds: [human.id, persona.id] } // (4)
  });
  const result = await runAgent(sam, "What do you know about me?", {
    memory,
    run: { userId: "chad" }
  });
  console.log(result.content);
  return { memory, human, persona, result };
}

if (process.argv[1] === import.meta.filename) await main();
