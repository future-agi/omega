// MemoryPolicy.scopes: which scopes recall searches. The automatic writes go to `session` whatever
// this list says.
import { agent, InMemoryMemoryStore, runAgent, type MemoryScope } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const profile = { scope: "user" as const, ownerId: "ada", tags: [], importance: 0.8 };
  await memory.put({ ...profile, content: "Ada prefers aisle seats." });
  const seatHelper = (scopes: MemoryScope[]) =>
    agent({
      name: "Seat helper",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini",
      memory: { enabled: true, scopes, writeUserMessages: true }
    });

  const run = { userId: "ada" }; // no sessionId: every run starts a new session
  const ask = (scopes: MemoryScope[]) =>
    runAgent(seatHelper(scopes), "Which seats do I like?", { memory, run });
  const sessionOnly = await ask(["session"]); // (1)
  const withUser = await ask(["user", "session"]); // (2)
  const none = await ask([]); // (3)
  return { sessionOnly, withUser, none };
}

if (process.argv[1] === import.meta.filename) await main();
