// An agent with a memory policy: before the model call, the runtime searches the store, packs the
// results with the policy's topK and contextBudget, and appends the rendered pack to the system prompt.
import { InMemoryMemoryStore, runAgent } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  for (const content of [
    "Refund approval: a manager signs any refund over 500 USD.",
    "A refund goes back to the original card.",
    "The refund window closes after 90 days.",
    "The office closes at 18:00 on Fridays."
  ]) {
    await memory.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 1 });
  }

  const result = await runAgent(
    {
      name: "Refund desk",
      instructions: "Answer in one sentence, from memory.",
      model: "openai:gpt-4o-mini",
      memory: {
        enabled: true,
        scopes: ["workspace"], // (1)
        topK: 5, // (2)
        contextBudget: 30, // (3)
        retrieval: { mode: "hybrid" }
      }
    },
    "Who signs a refund approval?",
    { memory, run: { workspaceId: "acme" } } // (4)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
