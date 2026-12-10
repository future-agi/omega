// recallProbes: record what a few queries return before export, then re-run them after import. The
// check passes when the destination recalls the same contents in the same order.
import {
  InMemoryMemoryStore,
  captureMemoryRecallProbes,
  exportPortableMemoryBundleFromStore,
  importPortableMemoryBundle,
  verifyPortableMemoryRecall,
  type MemoryQuery
} from "@omega/memory";

export async function main() {
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [] };
  const fact = (content: string, importance: number) => ({ ...acme, content, importance });
  const source = new InMemoryMemoryStore();
  await source.put(fact("Invoices above 50000 USD need a second signature.", 0.9));
  await source.put(fact("Invoices are paid on the 15th of each month.", 0.5));

  const query: MemoryQuery = {
    text: "invoice signature",
    scopes: ["workspace"],
    workspaceId: "acme"
  };
  const recallProbes = await captureMemoryRecallProbes(source, [query]); // (1)
  const options = { exporterId: "acme", recallProbes };
  const bundle = await exportPortableMemoryBundleFromStore(source, options);

  const fresh = new InMemoryMemoryStore(); // (2)
  await importPortableMemoryBundle(bundle, fresh);
  const intoFresh = await verifyPortableMemoryRecall(bundle, fresh);

  const crowded = new InMemoryMemoryStore(); // (3)
  await crowded.put(fact("Invoice signature rules: see the finance wiki.", 1));
  await importPortableMemoryBundle(bundle, crowded);
  const intoCrowded = await verifyPortableMemoryRecall(bundle, crowded);

  return { recallProbes, intoFresh, intoCrowded };
}

if (process.argv[1] === import.meta.filename) await main();
