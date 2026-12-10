// MemorySnapshotExportOptions and MemorySnapshotRestoreOptions: which records a bundle holds, its
// label and metadata, whether it carries the operation log, and what a restore records.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (workspaceId: string, content: string) =>
    store.put(
      { scope: "workspace", workspaceId, kind: "semantic", content, tags: [], importance: 1 }
    );
  await put("acme", "Acme pays net 30.");
  await put("globex", "Globex pays net 60.");

  const acme = await store.exportSnapshot({
    workspaceId: "acme", // (1)
    label: "acme-2026-09",
    metadata: { ticket: "OPS-12" }, // (2)
    includeOperations: false // (3)
  });
  await store.restoreSnapshot(acme, {
    actor: { userId: "ops-oncall" }, // (4)
    metadata: { reason: "undo bad import" }
  });
  const restore = (await store.listOperations()).at(-1);
  return {
    records: acme.records.map((record) => record.content),
    label: acme.snapshot.label,
    operations: acme.operations.length,
    afterRestore: (await store.list()).map((record) => record.content),
    restoreBy: restore?.actorUserId,
    restoreMetadata: restore?.metadata
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
