// The core SqliteMemoryStore as an agent's store: the same memory policy, persisted in one SQLite
// file through node:sqlite (Node 22.13 or later).
import { agent, runAgent, SqliteMemoryStore } from "@omega/core";

export async function main(databasePath = ".omega/memory.db") {
  const memory = await SqliteMemoryStore.open(databasePath, { timeoutMs: 5000 }); // (1)
  try {
    const helper = agent({
      name: "Trip helper",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini",
      memory: {
        enabled: true,
        scopes: ["session"],
        writeUserMessages: true,
        writeAssistantMessages: true
      }
    });
    const run = { sessionId: "trip-1", userId: "ada" };
    await runAgent(helper, "My flight to Lisbon leaves at 07:40.", { memory, run });
    const answer = await runAgent(helper, "When does my flight leave?", { memory, run }); // (2)
    return { answer, stored: await memory.list("session") };
  } finally {
    memory.close(); // (3)
  }
}

if (process.argv[1] === import.meta.filename) await main();
