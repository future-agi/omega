// A tool that writes memory: context.remember stores a record exactly as given, and
// checkMemoryDurability reads it back before the tool tells the model it is saved.
import { agent, checkMemoryDurability, FileMemoryStore, runAgent, tool } from "@omega/core";

export async function main(storePath = ".omega/memory.json") {
  const memory = new FileMemoryStore(storePath);
  const remember = tool({
    name: "remember",
    description: "Save a lasting preference of the signed-in user.",
    inputSchema: { fact: "string" },
    execute: async ({ fact }: { fact: string }, context) => {
      if (context.userId === undefined) {
        return { ok: false, error: "No signed-in user: nothing stored." }; // (1)
      }
      const record = await context.remember({
        scope: "user",
        ownerId: context.userId, // (2)
        kind: "preference",
        content: fact,
        tags: ["profile"],
        importance: 0.8
      });
      const check = await checkMemoryDurability(memory, record.id); // (3)
      return check.durable
        ? { ok: true, checkedAgainst: check.checkedAgainst }
        : { ok: false, error: "NOT stored: the write did not reach the store." };
    }
  });
  const concierge = agent({
    name: "Concierge",
    instructions: "Save lasting preferences with the remember tool. Answer from memory.",
    model: "openai:gpt-4o-mini",
    tools: [remember],
    memory: { enabled: true, scopes: ["user"] }
  });

  const monday = await runAgent(concierge, "Remember that I prefer aisle seats.", {
    memory,
    run: { userId: "ada", sessionId: "monday" }
  });
  const friday = await runAgent(concierge, "Which seats do I prefer?", {
    memory,
    run: { userId: "ada", sessionId: "friday" } // (4)
  });
  return { monday, friday };
}

if (process.argv[1] === import.meta.filename) await main();
