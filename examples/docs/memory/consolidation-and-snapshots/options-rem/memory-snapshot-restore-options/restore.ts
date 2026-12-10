// MemorySnapshotRestoreOptions: a restore always replaces records, blocks and links. These options
// decide whether the operation log is replaced too, and what the restore entry records.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const acme = { scope: "workspace", workspaceId: "acme", kind: "semantic" } as const;
  const terms = (content: string) => ({ ...acme, content, tags: [], importance: 1 });
  await store.put(terms("Acme pays net 30."));
  const good = await store.exportSnapshot({ label: "before-import" });
  await store.put(terms("Acme pays net 90.")); // a bad import
  const log = async () => (await store.listOperations()).map((operation) => operation.kind);

  const restored = await store.restoreSnapshot(good, {
    actor: { userId: "ops-oncall" }, // (1)
    metadata: { reason: "bad CRM import" }
  });
  const kept = await log(); // (2)
  const entry = (await store.listOperations({ kind: "snapshot.restore" }))[0];

  await store.restoreSnapshot(good, { replaceOperations: true }); // (3)
  const replaced = await log();
  return {
    contents: (await store.list()).map((record) => record.content),
    returned: { label: restored.label?.split(":")[0], metadata: restored.metadata },
    kept,
    replaced,
    entry: { by: entry?.actorUserId, metadata: entry?.metadata }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
