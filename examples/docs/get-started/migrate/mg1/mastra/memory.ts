// Mastra memory with a thread and a resource, ported. The thread becomes the run's sessionId and the
// resource its userId. The memory policy stores each turn and recalls the relevant ones into the next
// run of the same session.
import { agent, runAgent } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";

const memoryAgent = agent({
  name: "Memory Agent",
  instructions: "Answer in one sentence, from memory when you can.",
  model: "openai:gpt-4o-mini",
  memory: {
    enabled: true, // (1)
    scopes: ["session"],
    writeUserMessages: true,
    writeAssistantMessages: true
  }
});

export async function main() {
  const memory = new InMemoryMemoryStore(); // (2)
  const thread = { sessionId: "conversation-123", userId: "user-123" }; // (3)
  const other = { sessionId: "conversation-456", userId: "user-123" };

  const turns = [
    await runAgent(memoryAgent, "Remember my favorite color is blue.", { memory, run: thread }),
    await runAgent(memoryAgent, "What's my favorite color?", { memory, run: thread }),
    await runAgent(memoryAgent, "What's my favorite color?", { memory, run: other }) // (4)
  ];
  for (const turn of turns) {
    const recalled = turn.memoriesRecalled?.length ?? 0;
    console.log(`${turn.sessionId}: ${turn.content} (recalled ${recalled})`);
  }
  return turns;
}

if (process.argv[1] === import.meta.filename) await main();
