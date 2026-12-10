// A store that outlives its process, for memory/stores "Keep the file between runs". `write` puts one
// record and exits; `read` is a separate process that opens the same file and recalls it. The path is
// the second argument and defaults to .omega/memory.json (the ignored .omega/ tree). From the repository root:
//   node --import tsx examples/docs/memory/stores/persistent-store.ts write
//   node --import tsx examples/docs/memory/stores/persistent-store.ts read
import { FileMemoryStore } from "@omega/memory";

export async function main(mode: string | undefined, filePath = ".omega/memory.json") {
  const store = new FileMemoryStore(filePath);
  if (mode === "write") {
    const saved = await store.put({
      scope: "workspace",
      workspaceId: "acme",
      kind: "procedural",
      content: "Invoices above 50,000 USD need a second signature.",
      tags: ["policy", "finance"],
      importance: 0.9
    });
    console.log(`wrote ${saved.id} to ${filePath}`);
    return saved;
  }
  if (mode === "read") {
    const hits = await store.search({
      text: "Which invoices need a second signature?",
      scopes: ["workspace"],
      workspaceId: "acme"
    });
    console.log(`${hits.length} record(s) in ${filePath}`);
    for (const hit of hits) console.log(`${hit.record.id} ${hit.record.content}`);
    return hits;
  }
  throw new Error("usage: persistent-store.ts write|read [file]");
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
