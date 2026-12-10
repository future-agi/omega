// MemoryStoreMutationOptions, the second argument of put and delete: actor names who made the
// change in the operation log; redactContent logs a delete without the deleted content.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const card = (content: string) =>
    ({ scope: "global" as const, content, tags: [], importance: 0.5 });
  const actor = { agentId: "support-bot", userId: "ada" }; // (1)
  const kept = await store.put(card("Card ends in 4242."), { actor });
  const gone = await store.put(card("Card ends in 1881."));

  await store.delete(kept.id, { actor }); // (2)
  await store.delete(gone.id, { redactContent: true }); // (3)
  const operations = await store.listOperations();
  return operations.map((op) => ({
    kind: op.kind,
    actor: op.actorAgentId ?? "-",
    content: String(
      op.before?.content ?? op.after?.content ?? `(redacted: ${op.metadata?.beforeSha256})`
    )
  }));
}

if (process.argv[1] === import.meta.filename) await main();
