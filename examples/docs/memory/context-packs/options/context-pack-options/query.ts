// `query`: the text the pack answers, recorded on the pack and folded into its version fingerprint.
import { InMemoryMemoryStore, buildContextPack } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 1,
    content: "A refund goes back to the original card." });
  const query = { text: "refund", scopes: ["workspace" as const], workspaceId: "acme" };
  const results = await store.search(query);

  const unnamed = buildContextPack(results); // (1)
  const named = buildContextPack(results, { query: "refund" }); // (2)
  const again = buildContextPack(results, { query: "refund" });
  return { unnamed, named, again };
}

if (process.argv[1] === import.meta.filename) await main();
