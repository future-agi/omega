// MemoryPolicy.retrieval: the retrieval policy of the recall search. A quoted input or a single
// opaque id becomes an exact lookup instead, and then this policy is not used.
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const gates = { scope: "workspace" as const, workspaceId: "airport", tags: [], importance: 0.5 };
  await memory.put({ ...gates, content: "Flight TP123 boards at gate B12." });
  await memory.put({ ...gates, content: "Gate B14 is closed for repairs." });
  const gateHelper = (retrieval: { minScore?: number }) =>
    agent({
      name: "Gate helper",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini",
      memory: { enabled: true, scopes: ["workspace"], retrieval }
    });

  const run = { workspaceId: "airport" };
  const plain = await runAgent(gateHelper({}), "Which gate does TP123 use?", { memory, run }); // (1)
  const strict = gateHelper({ minScore: 4 }); // (2)
  const filtered = await runAgent(strict, "Which gate does TP123 use?", { memory, run });
  const quoted = await runAgent(strict, '"gate B12"', { memory, run }); // (3)
  return { plain, filtered, quoted };
}

if (process.argv[1] === import.meta.filename) await main();
