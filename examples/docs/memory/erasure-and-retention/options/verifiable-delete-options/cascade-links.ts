// VerifiableDeleteOptions.cascadeLinks: what happens to links that point at the erased record.
import { InMemoryMemoryStore, verifiablyDeleteMemory } from "@omega/memory";

async function storeWithALink() {
  const store = new InMemoryMemoryStore();
  const oldAddress = await store.put({
    scope: "user", ownerId: "alice", content: "Alice lives in Porto.", tags: [], importance: 0.5
  });
  const newAddress = await store.put({
    scope: "user", ownerId: "alice", content: "Alice lives in Lisbon.", tags: [], importance: 0.5
  });
  await store.createLink({ sourceId: newAddress.id, targetId: oldAddress.id, kind: "updates" });
  return { store, oldAddress };
}

export async function main() {
  const first = await storeWithALink();
  const cascaded = await verifiablyDeleteMemory(first.store, first.oldAddress.id); // (1)

  const second = await storeWithALink();
  const dangling = await verifiablyDeleteMemory(second.store, second.oldAddress.id, {
    cascadeLinks: false // (2)
  });

  const receipts = [["default", cascaded], ["cascadeLinks: false", dangling]] as const;
  for (const [label, receipt] of receipts) {
    console.log(
      `${label}: deleted ${receipt.deleted}, links removed ${receipt.cascadedLinkIds.length}, ` +
        `links left ${receipt.danglingLinkIds.length}, verified ${receipt.verified}`
    );
  }
  return { cascaded, dangling, linksLeft: await second.store.listLinks() };
}

if (process.argv[1] === import.meta.filename) await main();
