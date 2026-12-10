// MemorySnapshotRestoreOptions.expectedStateFingerprint: restore only over the state you read. A write made since
// makes the restore throw MemorySnapshotRestoreConflictError, and the store is left as it was.
import { InMemoryMemoryStore, MemorySnapshotRestoreConflictError, memorySnapshotStateFingerprint } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const acme = { scope: "workspace", workspaceId: "acme", kind: "semantic" } as const;
  const terms = (content: string) => ({ ...acme, content, tags: [], importance: 1 });
  await store.put(terms("Acme pays net 30."));
  const good = await store.exportSnapshot({ label: "before-import" });
  await store.put(terms("Acme pays net 90.")); // a bad import
  const state = async () => memorySnapshotStateFingerprint({
    records: await store.list(), blocks: await store.listBlocks(), links: await store.listLinks()
  });
  const read = await state(); // (1)

  await store.put(terms("Acme ships from Lyon.")); // another writer, after the read
  const refused = await store.restoreSnapshot(good, { expectedStateFingerprint: read }) // (2)
    .catch((error: unknown) => error);
  const afterRefusal = (await store.list()).length;

  await store.restoreSnapshot(good, { expectedStateFingerprint: await state() }); // (3)
  return {
    refused: refused instanceof MemorySnapshotRestoreConflictError ? refused.code : "restored",
    afterRefusal,
    contents: (await store.list()).map((record) => record.content)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
