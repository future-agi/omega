// MemoryVersionSnapshotOptions: which records and blocks `snapshot()` fingerprints, plus a label
// and metadata. Each call is logged as a `snapshot.create` operation.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const note = (content: string) =>
    ({ content, kind: "semantic" as const, tags: [], importance: 1 });
  await store.put({ ...note("Acme pays net 30."), scope: "workspace", workspaceId: "acme" });
  await store.put({ ...note("Globex pays net 60."), scope: "workspace", workspaceId: "globex" });
  await store.put({ ...note("Invoices go out Mondays."), scope: "org", orgId: "holding" });
  await store.createBlock({ label: "Tone", content: "Short.", scope: "org", namespace: "style" });
  await store.createBlock({ label: "Fees", content: "None.", scope: "org", namespace: "billing" });

  const acme = await store.snapshot({
    workspaceId: "acme", // (1)
    label: "acme-before-import", // (2)
    metadata: { ticket: "OPS-7" }
  });
  const acmeWorkspace = await store.snapshot({ scope: "workspace", workspaceId: "acme" }); // (3)
  const style = await store.snapshot({ namespace: "style" }); // (4)
  const logged = (await store.listOperations({ kind: "snapshot.create" }))[0];

  return {
    acme: { records: acme.records.length, blocks: acme.blocks.length, label: acme.label },
    acmeWorkspace: { records: acmeWorkspace.records.length, blocks: acmeWorkspace.blocks.length },
    style: { records: style.records.length, blocks: style.blocks.length },
    logged: logged?.metadata
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
