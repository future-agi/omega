// VerifiableDeleteOptions.reason, requestedBy and now: what the receipt records about the request.
import {
  InMemoryMemoryStore,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemory
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const record = await store.put({
    scope: "user", ownerId: "alice", content: "Born 1990-04-02.", tags: [], importance: 0.5
  });

  const receipt = await verifiablyDeleteMemory(store, record.id, {
    reason: "Erasure request, ticket PRIV-2291", // (1)
    requestedBy: "privacy@example.com", // (2)
    now: () => "2026-09-25T10:00:00.000Z" // (3)
  });

  console.log(`reason: ${receipt.reason}`);
  console.log(`requestedBy: ${receipt.requestedBy}`);
  console.log(`deletedAt: ${receipt.deletedAt}`);
  console.log(summarizeMemoryDeletionReceipt(receipt).replace(record.id, "<id>")); // (4)
  return receipt;
}

if (process.argv[1] === import.meta.filename) await main();
