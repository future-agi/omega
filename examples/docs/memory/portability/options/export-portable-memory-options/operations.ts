// operations: which operation-log entries travel with the records. The store-level export reads
// the store's own log unless you pass a list; the record-level export carries none unless you do.
import {
  InMemoryMemoryStore,
  exportPortableMemoryBundle,
  exportPortableMemoryBundleFromStore,
  verifyPortableMemoryBundle
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const note = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.6 };
  const kept = await store.put({ ...note, content: "The on-call rota changes on Mondays." });
  const removed = await store.put({ ...note, content: "The old VPN host is vpn1.acme.example." });
  await store.delete(removed.id);

  const exporterId = "acme";
  const withLog = await exportPortableMemoryBundleFromStore(store, { exporterId }); // (1)
  const recordsOnly = exportPortableMemoryBundle(await store.list(), { exporterId }); // (2)
  const operations: never[] = [];
  const noLog = await exportPortableMemoryBundleFromStore(store, { exporterId, operations }); // (3)

  const summary = (bundle: typeof withLog) => ({
    records: bundle.entries.map((entry) => entry.record.content),
    operations: bundle.operations.map((operation) => operation.kind),
    ok: verifyPortableMemoryBundle(bundle).ok,
    holdsDeletedText: JSON.stringify(bundle.operations).includes("vpn1.acme.example") // (4)
  });
  return {
    kept: kept.id,
    withLog: summary(withLog),
    recordsOnly: summary(recordsOnly),
    noLog: summary(noLog)
  };
}

if (process.argv[1] === import.meta.filename) await main();
