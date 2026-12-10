// MemoryPolicy.writeUserMessages, writeAssistantMessages and tags: what the runtime stores after a
// run. Each write is a session-scoped record of importance 0.3.
import { agent, InMemoryMemoryStore, runAgent, type MemoryPolicy } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const notes = (writes: Omit<MemoryPolicy, "enabled" | "scopes">) =>
    agent({
      name: "Notes",
      instructions: "Confirm in one sentence.",
      model: "openai:gpt-4o-mini",
      memory: { enabled: true, scopes: ["session"], ...writes }
    });
  const run = { sessionId: "trip-1", userId: "ada", orgId: "acme", workspaceId: "travel" };
  const tell = (writes: Omit<MemoryPolicy, "enabled" | "scopes">, text = "My hotel is the Alfama Inn.") =>
    runAgent(notes(writes), text, { memory, run });

  const userOnly = await tell({ writeUserMessages: true, tags: ["trip"] }); // (1)
  const both = await tell({ writeUserMessages: true, writeAssistantMessages: true }, "My flight lands at 14:20."); // (2)
  const neither = await tell({}); // (3)
  return { userOnly, both, neither };
}

if (process.argv[1] === import.meta.filename) await main();
