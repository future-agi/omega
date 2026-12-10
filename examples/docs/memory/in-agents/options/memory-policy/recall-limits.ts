// MemoryPolicy.topK and contextBudget: how many records recall returns, and how many estimated
// tokens of them reach the system prompt.
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

const FACTS = [
  "A deploy to production needs a green staging run.",
  "No deploy is allowed on Fridays.",
  "The deploy window is 10:00 to 16:00 UTC.",
  "Announce every deploy in the releases channel."
];

export async function main() {
  const memory = new InMemoryMemoryStore();
  for (const content of FACTS) {
    await memory.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 1 });
  }
  const releaseHelper = (limits: { topK?: number; contextBudget?: number }) =>
    agent({
      name: "Release helper",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini",
      memory: { enabled: true, scopes: ["workspace"], ...limits }
    });

  const run = { workspaceId: "acme" };
  const ask = (limits: { topK?: number; contextBudget?: number }) =>
    runAgent(releaseHelper(limits), "Can I deploy today?", { memory, run });
  const all = await ask({}); // (1)
  const topTwo = await ask({ topK: 2 }); // (2)
  const budget = await ask({ contextBudget: 20 }); // (3)
  return { all, topTwo, budget };
}

if (process.argv[1] === import.meta.filename) await main();
