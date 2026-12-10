import {
  InMemoryMemoryStore,
  createProvenanceStampingMemoryStore,
  explainMemoryRecall,
  isMemoryConnector,
  summarizeMemoryProvenance
} from "@omega/memory";

export async function main() {
  const inner = new InMemoryMemoryStore();
  const store = createProvenanceStampingMemoryStore(inner, { // (1)
    source: "conversation",
    writerAgentId: "support-agent",
    sessionId: "s-42",
    now: () => "2026-09-25T09:00:00.000Z"
  });
  const alice = { scope: "user" as const, ownerId: "alice", tags: [], importance: 0.5 };
  await store.put({ ...alice, content: "Alice prefers email over phone calls." });
  await inner.put({ ...alice, content: "Alice prefers invoices by email." }); // (2)

  for (const record of await store.list()) {
    console.log(`${record.content} -> ${summarizeMemoryProvenance(record)}`);
  }
  const explanation = await explainMemoryRecall(store, { // (3)
    text: "Alice prefers email", scopes: ["user"], ownerId: "alice"
  });
  const { surfaced, unattributedCount } = explanation;
  console.log(`surfaced ${surfaced.length}, unattributed ${unattributedCount}`);
  console.log(`still a connector with links: ${isMemoryConnector(store)}`); // (4)
  return { explanation, records: await store.list() };
}

if (process.argv[1] === import.meta.filename) await main();
