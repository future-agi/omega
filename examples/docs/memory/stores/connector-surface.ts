// Code that takes any MemoryStore can ask for the wider MemoryConnector surface with
// isMemoryConnector: blocks, links, the operation log and projections.
import {
  InMemoryMemoryStore,
  isMemoryConnector,
  SqliteVectorMemoryStore,
  type MemoryStore
} from "@omega/memory";

async function describeStore(store: MemoryStore) {
  if (!isMemoryConnector(store)) return "MemoryStore only: no blocks, links or log"; // (1)
  const block = await store.createBlock({ label: "tone", content: "Be brief.", scope: "global" });
  await store.attachBlock(block.id, "trip-helper");
  const view = await store.project(); // (2)
  const log = await store.listOperations(); // (3)
  const nodes = view.nodes.map((node) => `${node.kind}:${node.label}`).join(", ");
  return `nodes ${nodes}; log ${log.map((entry) => entry.kind).join(", ")}`;
}

export async function main() {
  const vector = await SqliteVectorMemoryStore.open(":memory:");
  try {
    return {
      inMemory: await describeStore(new InMemoryMemoryStore()),
      vector: await describeStore(vector)
    };
  } finally {
    await vector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
