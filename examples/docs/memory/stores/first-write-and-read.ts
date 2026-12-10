// The "Smallest working example" of memory/stores: write a record to a JSON file store, then read
// it back through a second store over the same file, the way a restarted process would.
import { FileMemoryStore } from "@omega/memory";

export async function main(filePath = ".omega/memory.json") {
  const store = new FileMemoryStore(filePath); // (1)
  await store.put({
    scope: "workspace",
    workspaceId: "acme", // (2)
    kind: "procedural",
    content: "Invoices above 50,000 USD need a second signature.",
    tags: ["policy", "finance"],
    importance: 0.9 // (3)
  });

  const restarted = new FileMemoryStore(filePath);
  const hits = await restarted.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme" // (4)
  });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  console.log(`reason: ${hits[0]?.reason}`);
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
