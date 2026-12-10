// `mode`: how a record is matched. The same query under keyword, hybrid and exact.
import { InMemoryMemoryStore, type MemoryRetrievalMode } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme" } as const;
  await store.put({ ...scope, content: "Invoices above 50,000 USD need a second signature.",
    tags: ["finance"], importance: 0.9, kind: "procedural" });
  await store.put({ ...scope, content: "Signature cards are kept in the finance office.",
    tags: [], importance: 0.5 });

  const ranked: Record<string, string[]> = {};
  for (const mode of ["keyword", "hybrid", "exact"] as MemoryRetrievalMode[]) {
    const results = await store.search({
      ...scope,
      scopes: ["workspace"],
      text: "second signature",
      retrieval: { mode, strategy: "off" } // (1)
    });
    ranked[mode] = results.map((result) => `${result.score.toFixed(2)}  ${result.record.content}`);
    console.log(`${mode}\n  ${ranked[mode]!.join("\n  ") || "(nothing)"}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
