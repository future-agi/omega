// MemoryPolicy.enabled: the master switch. Off, the run neither recalls nor writes, whatever the
// scopes and write flags say.
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const gate = { scope: "session" as const, sessionId: "s1", tags: [], importance: 0.5 };
  await memory.put({ ...gate, content: "Ada's gate is B12." });
  const gateHelper = (enabled: boolean) =>
    agent({
      name: "Gate helper",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini",
      memory: {
        enabled,
        scopes: ["session"],
        writeUserMessages: true,
        writeAssistantMessages: true
      }
    });

  const run = { sessionId: "s1" };
  const on = await runAgent(gateHelper(true), "Which gate is mine?", { memory, run }); // (1)
  const off = await runAgent(gateHelper(false), "Which gate is mine?", { memory, run }); // (2)
  return { on, off, stored: await memory.list() };
}

if (process.argv[1] === import.meta.filename) await main();
