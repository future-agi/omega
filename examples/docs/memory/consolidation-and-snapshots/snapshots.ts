// Snapshots of a record store: export a bundle, change the store, see the difference, and restore
// the earlier state with its record ids.
import { diffMemorySnapshotBundles, InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme" } as const;
  const add = (content: string) =>
    store.put({ ...scope, kind: "semantic", content, tags: [], importance: 0.5 });
  const terms = await add("Invoices are due in 30 days.");
  await add("Support answers within one day.");

  const before = await store.exportSnapshot({ label: "before-cleanup" }); // (1)
  await store.delete(terms.id);
  await add("Support answers within four hours.");
  const after = await store.exportSnapshot({ label: "after-cleanup" });

  const diff = diffMemorySnapshotBundles(before, after); // (2)
  await store.restoreSnapshot(before); // (3)
  const ids = (records: readonly { id: string }[]) =>
    JSON.stringify(records.map((r) => r.id).sort());
  return {
    label: before.snapshot.label,
    added: diff.records.added.map((item) => item.label),
    removed: diff.records.removed.map((item) => item.label),
    sameIdsAsBefore: ids(await store.list()) === ids(before.records),
    lastOperation: (await store.listOperations()).at(-1)?.kind // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
