// What erasure does not reach: a snapshot bundle taken before the erasure still holds the record.
// The store that erased the record refuses to restore that bundle, unless the restore passes allowErased: true.
import { InMemoryMemoryStore, verifiablyDeleteMemory } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
  const record = await store.put({
    scope: "user", ownerId: "alice", content: "Phone: +351 912 345 678.", tags: [], importance: 0.5
  });
  const backup = await store.exportSnapshot(); // (1)

  const receipt = await verifiablyDeleteMemory(store, record.id);
  const inBackup = JSON.stringify(backup).includes("912 345 678");
  const refused = await store.restoreSnapshot(backup).then(
    () => false,
    (error: Error) => error.message.startsWith("Memory restore refused")
  ); // (2)
  const liveAfterRefusal = (await store.list()).some((r) => r.id === record.id);
  await store.restoreSnapshot(backup, { allowErased: true }); // (3)
  const restored = (await store.list()).some((r) => r.id === record.id);
  const operations = await store.listOperations();
  const inOperationLog = JSON.stringify(operations).includes("912 345 678"); // (4)

  console.log(`receipt verified: ${receipt.verified}, residual: ${receipt.auditContentResidual}`);
  console.log(`phone number in the earlier snapshot: ${inBackup}`);
  console.log(`restore refused: ${refused}, record live after the refusal: ${liveAfterRefusal}`);
  console.log(`record back after a restore with allowErased: ${restored}`);
  console.log(`phone number in the operation log after that restore: ${inOperationLog}`);
  return { receipt, inBackup, refused, liveAfterRefusal, restored, inOperationLog };
}

if (process.argv[1] === import.meta.filename) await main();
