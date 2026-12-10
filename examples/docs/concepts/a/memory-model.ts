// The memory read and write paths in one agent. Before the first model call, the runtime searches
// the store for the run's scopes and identity and puts what it finds in the system prompt. After
// the answer, it writes the user's message back as a session record. A user-scoped record reaches
// only a run for that same user.
import { InMemoryMemoryStore, agent, runAgent, type MemoryRecord } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore(); // (1)
  await memory.put({
    scope: "user", // (2)
    ownerId: "ana",
    kind: "preference",
    content: "Ana prefers aisle seats on every flight.",
    tags: ["travel"],
    importance: 0.8
  });

  const travelDesk = agent({
    name: "Travel desk",
    instructions: "Book travel. Use what you remember about the traveller.",
    model: "openai:gpt-4o-mini",
    memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true } // (3)
  });
  const question = "Which seat should I book on my Oslo flight?";

  const forAna = await runAgent(travelDesk, { input: question, userId: "ana" }, { memory });
  const forBo = await runAgent(travelDesk, { input: question, userId: "bo" }, { memory });
  const noUser = await runAgent(travelDesk, question, { memory }); // (4)

  const recalled = (records: readonly MemoryRecord[] = []) =>
    records.length > 0 ? records.map((r) => r.content).join("; ") : "nothing";
  console.log(`ana recalled: ${recalled(forAna.memoriesRecalled)}`);
  console.log(`bo recalled: ${recalled(forBo.memoriesRecalled)}`);
  console.log(`no user recalled: ${recalled(noUser.memoriesRecalled)}`);
  console.log(`ana's run wrote: [${forAna.memoriesWritten.map((r) => r.scope).join(", ")}]`);
  return { forAna, forBo, noUser, memory };
}

if (process.argv[1] === import.meta.filename) await main();
