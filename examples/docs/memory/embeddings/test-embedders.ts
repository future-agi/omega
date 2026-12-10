// Two deterministic embedders that need no credentials. Both make the embedding leg run; neither
// knows what words mean, so use them to test wiring, not ranking quality.
import { createForgeEmbedder, lexicalFallbackEmbed } from "@omega/core";
import { InMemoryMemoryStore, type MemoryEmbedder } from "@omega/memory";

const tokenHash: MemoryEmbedder = {
  id: "token-hash-64",
  embed: (text) => lexicalFallbackEmbed(text, 64) // (1)
};

export async function main() {
  const embedders: Record<string, MemoryEmbedder> = {
    forge: createForgeEmbedder(), // (2)
    "token-hash": tokenHash
  };
  const top: Record<string, string> = {};
  for (const [name, embedder] of Object.entries(embedders)) {
    const store = new InMemoryMemoryStore({ embedder });
    const alice = { scope: "user" as const, ownerId: "alice", tags: [], importance: 0.5 };
    await store.put({ ...alice, content: "Alice goes hiking in the Alps every summer." });
    await store.put({ ...alice, content: "Alice's Go service handles 50k requests a second." });
    for (const text of ["outdoor activities", "zzzz", "summer hiking"]) {
      const [best] = await store.search({ text, scopes: ["user"], ownerId: "alice", limit: 1 });
      top[`${name} / ${text}`] = best === undefined ? "(nothing)" : best.record.content;
    }
  }
  return top;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
