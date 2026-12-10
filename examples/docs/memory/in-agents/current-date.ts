// "Memory in agents": answer on a fixed day with the run option currentDate.
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

const memory = new InMemoryMemoryStore();
const desk = agent({ name: "Desk", instructions: "Answer from memory.", model: "openai:gpt-4o-mini", tools: [], memory: true });

await runAgent(desk, "What did Ana start last week?", {
  memory,
  run: { userId: "ana", currentDate: "2023-06-27" }
});
