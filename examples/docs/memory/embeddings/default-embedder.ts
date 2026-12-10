// The process default embedder: install a source once at startup; every store that passes no
// `embedder` uses it, `null` opts a store out, and an explicit embedder always wins.
import {
  InMemoryMemoryStore,
  setDefaultMemoryEmbedderSource,
  type MemoryEmbedder
} from "@omega/memory";

const wordCount = (id: string): MemoryEmbedder => ({
  id,
  embed: (text) => [text.split(" ").length, 1]
});

export async function main() {
  let built = 0;
  setDefaultMemoryEmbedderSource(() => {
    built += 1;
    return wordCount("process-default"); // (1)
  });
  try {
    const stores = {
      omitted: new InMemoryMemoryStore(), // (2)
      "null": new InMemoryMemoryStore({ embedder: null }), // (3)
      explicit: new InMemoryMemoryStore({ embedder: wordCount("my-embedder") }) // (4)
    };
    const used: Record<string, unknown> = {};
    for (const [name, store] of Object.entries(stores)) {
      await store.put({ scope: "global", tags: [], importance: 0.5, content: "Refund rules" });
      const [hit] = await store.search({
        text: "refunds",
        scopes: ["global"],
        retrieval: { mode: "hybrid", strategy: "off" }
      });
      used[name] = hit?.signals?.embedderId ?? "(no embedding leg)";
    }
    return { used, built };
  } finally {
    setDefaultMemoryEmbedderSource(undefined); // (5)
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
