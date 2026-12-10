// MemoryDocumentBinding: every id you set is stored on each record, and a re-ingest replaces only
// the records whose whole binding matches, all six fields.
import {
  InMemoryMemoryStore,
  ingestMemoryDocument,
  type MemoryDocumentBinding
} from "@omega/memory";

const provenance = { sourceUri: "wiki://ops/runbook", channel: "connector:wiki", actor: "sync" };

export async function main() {
  const store = new InMemoryMemoryStore();
  const ingest = (binding: MemoryDocumentBinding, text: string) =>
    ingestMemoryDocument({ id: "runbook", text, binding, provenance }, { store });

  const opsInAcme = { scope: "workspace", workspaceId: "ops", orgId: "acme" } as const; // (1)
  await ingest(opsInAcme, "Page the on-call engineer.");
  await ingest(opsInAcme, "Page the on-call lead."); // (2)
  await ingest({ scope: "workspace", workspaceId: "ops" }, "Restart the worker first."); // (3)

  let unbound = "";
  try {
    await ingest({ scope: "session" }, "Scratch notes."); // (4)
  } catch (error) {
    unbound = (error as { code: string }).code;
  }
  const records = await store.list("workspace");
  return {
    records: records.map((r) => `${r.orgId ?? "no org"} / ${r.workspaceId}: ${r.content}`),
    unbound
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
