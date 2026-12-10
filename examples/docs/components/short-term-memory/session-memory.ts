// Let memory carry the conversation: with the "session" memory preset, the runtime stores each turn
// after the run and recalls the relevant ones into the system prompt of the next run in the session.
import { agent, createOmega, createProviderFromModel, InMemoryMemoryStore } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore(); // (1)
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory,
    agents: [
      agent({
        name: "Trip helper",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini",
        memory: "session" // (2)
      })
    ]
  });

  const chat = app.session({ id: "trip-3", userId: "traveller-1" });
  const first = await chat.run("My flight to Lisbon leaves at 07:40.");
  const second = await chat.run("When does my flight leave?"); // (3)
  const elsewhere = await app.session({ userId: "traveller-1" }).run("When does my flight leave?");

  const stored = await memory.list();
  return { first, second, elsewhere, stored };
}

if (process.argv[1] === import.meta.filename) await main();
