// What the store does with your embedder: it embeds only records the query may see, in one batch per
// side, never embeds a record twice, and never calls it for an exact lookup.
import { InMemoryMemoryStore, type MemoryEmbedder, type MemoryEmbeddingKind } from "@omega/memory";

export async function main() {
  const calls: { kind: MemoryEmbeddingKind | undefined; texts: readonly string[] }[] = [];
  const embedder: MemoryEmbedder = {
    id: "recording-v1",
    embed: (text) => [text.length, 1],
    async embedMany(texts, kind) {
      calls.push({ kind, texts }); // (1)
      return texts.map((text) => ({ vector: [text.length, 1] }));
    }
  };
  const store = new InMemoryMemoryStore({ embedder });
  await store.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.5,
    content: "Acme refunds need a manager." });
  await store.put({ scope: "workspace", workspaceId: "globex", tags: [], importance: 0.5,
    content: "Globex refunds need a director." });

  const acme = { scopes: ["workspace" as const], workspaceId: "acme" };
  await store.search({ ...acme, text: "refund rules" }); // (2)
  await store.search({ ...acme, text: "refund owner" }); // (3)
  await store.search({ ...acme, text: "manager", retrieval: { mode: "exact" } }); // (4)
  return calls;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
