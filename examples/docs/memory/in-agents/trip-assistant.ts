// The "Smallest working example" of memory/in-agents: an agent whose memory policy stores each turn
// and recalls it on the next run of the same session, with no history passed between the runs.
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

const tripAssistant = agent({
  name: "Trip assistant",
  instructions: "Confirm travel details in one sentence. Answer questions from memory.",
  model: "openai:gpt-4o-mini",
  memory: {
    enabled: true, // (1)
    scopes: ["session"],
    writeUserMessages: true, // (2)
    writeAssistantMessages: true
  }
});

export async function main() {
  const memory = new InMemoryMemoryStore(); // (3)
  const run = { sessionId: "trip-1", userId: "ada" }; // (4)
  const inputs = [
    "My flight to Lisbon leaves at 07:40 from gate B12.",
    "When does my flight leave?"
  ];
  const results = [];
  for (const input of inputs) {
    const result = await runAgent(tripAssistant, input, { memory, run });
    const recalled = result.memoriesRecalled?.length ?? 0;
    console.log(`user: ${input}`);
    console.log(`assistant: ${result.content}`);
    console.log(`  recalled ${recalled}, stored ${result.memoriesWritten.length}`);
    results.push(result);
  }
  return { results, stored: await memory.list() };
}

if (process.argv[1] === import.meta.filename) await main();
