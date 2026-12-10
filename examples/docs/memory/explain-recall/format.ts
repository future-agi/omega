// Render an explanation as the plain-text block a person or a model reads.
import {
  InMemoryMemoryStore,
  createProvenanceStampingMemoryStore,
  explainMemoryRecall,
  formatMemoryRecallExplanation
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const stamped = createProvenanceStampingMemoryStore(store, {
    source: "conversation",
    writerAgentId: "support-bot",
    sessionId: "chat-7"
  }); // (1)
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.7 };
  await stamped.put({ ...acme, content: "Refund approval needs a manager." });
  await store.put({ ...acme, content: "Refund requests arrive by email." }, {
    actor: { userId: "ops" } // (2)
  });

  const explanation = await explainMemoryRecall(store, {
    text: "refund manager",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off" }
  });
  console.log(formatMemoryRecallExplanation(explanation)); // (3)
  return explanation;
}

if (process.argv[1] === import.meta.filename) await main();
