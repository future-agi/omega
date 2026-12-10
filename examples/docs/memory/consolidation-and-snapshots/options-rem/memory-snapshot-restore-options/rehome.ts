// MemorySnapshotRestoreOptions.allowOrgRehome: a restore never moves a record the store holds to another organization,
// unless the platform administrator sets allowOrgRehome with an actor; the snapshot.restore entry records the move.
import { InMemoryMemoryStore, MemorySnapshotOrgRehomeError, createMemorySnapshotBundle } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const shared = { scope: "workspace", workspaceId: "billing", kind: "semantic", tags: [] as string[], importance: 1 } as const;
  await store.put({ ...shared, orgId: "acme", content: "Invoices close on the 25th." });
  const good = await store.exportSnapshot({ label: "acme-billing" });
  const moved = createMemorySnapshotBundle({ // (1)
    snapshot: good.snapshot, blocks: [], links: [], operations: [],
    records: good.records.map((record) => ({ ...record, orgId: "globex" }))
  });

  const refused = await store.restoreSnapshot(moved).catch((error: unknown) => error); // (2)
  const admin = { userId: "platform-admin" };
  await store.restoreSnapshot(moved, { allowOrgRehome: true, actor: admin }); // (3)
  const entry = (await store.listOperations({ kind: "snapshot.restore" })).at(-1);
  return {
    refused: refused instanceof MemorySnapshotOrgRehomeError ? refused.code : "restored",
    orgIds: (await store.list()).map((record) => record.orgId),
    audit: entry?.metadata?.["orgRehome"]
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
