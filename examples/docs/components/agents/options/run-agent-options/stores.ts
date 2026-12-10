// RunAgentOptions: `memory` and `learning` as stores. The agent's `memory` and `learning` say
// what to keep; these runtime options say where it goes. Here both are stores you can read after
// the run.
import { InMemoryLearningStore, InMemoryMemoryStore, runAgent } from "@omega/core";
import { lookupOrder } from "./order-tools.ts";

export async function main() {
  const memory = new InMemoryMemoryStore(); // (1)
  const learning = new InMemoryLearningStore(); // (2)
  const result = await runAgent(
    {
      name: "Support",
      instructions: "Call lookup_order, then answer.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder],
      memory: "session"
    },
    "Where is order A-1042?",
    { memory, learning }
  );
  return { result, memories: await memory.list(), items: await learning.list() };
}

if (process.argv[1] === import.meta.filename) await main();
