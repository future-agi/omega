// verifiablyDeleteMemory: which receipt fields prove that an erasure is complete.
import {
  InMemoryMemoryStore,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt
} from "@omega/memory";

export function erasureComplete(receipt: MemoryDeletionReceipt): boolean {
  return receipt.found && receipt.verified && !receipt.auditContentResidual; // (1)
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const record = await store.put({
    scope: "user", ownerId: "alice", content: "IBAN ends in 4417.", tags: [], importance: 0.5
  });

  const erased = await verifiablyDeleteMemory(store, record.id);
  const again = await verifiablyDeleteMemory(store, record.id); // (2)
  const typo = await verifiablyDeleteMemory(store, "mem_does-not-exist"); // (3)

  const receipts = [["first call", erased], ["same id again", again], ["wrong id", typo]] as const;
  for (const [label, receipt] of receipts) {
    console.log(
      `${label}: found ${receipt.found}, deleted ${receipt.deleted}, ` +
        `verified ${receipt.verified}, complete ${erasureComplete(receipt)}`
    );
  }
  return { erased, again, typo };
}

if (process.argv[1] === import.meta.filename) await main();
