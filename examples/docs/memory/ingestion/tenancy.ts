// Tenancy is declared on every ingest and copied onto every record. Re-ingesting a document id
// replaces only the records of the same tenant, so two tenants can share an id safely.
import { InMemoryMemoryStore, ingestMemoryDocument, MemoryIngestError } from "@omega/memory";

const provenance = { sourceUri: "sqlite://erp/erp.vendors", channel: "sync", actor: "nightly" };

export async function main() {
  const store = new InMemoryMemoryStore();
  const vendors = (workspaceId: string, text: string) =>
    ingestMemoryDocument(
      { id: "erp.vendors", text, binding: { scope: "workspace", workspaceId }, provenance }, // (1)
      { store }
    );
  await vendors("tenant-a", "Kestrel Logistics is our haulage partner.");
  await vendors("tenant-b", "Ebro Fibres supplies our paper.");
  await vendors("tenant-b", "Ebro Fibres supplies our paper and card."); // (2)

  let unbound = "";
  try {
    await ingestMemoryDocument(
      { id: "erp.vendors", text: "x", binding: { scope: "workspace" }, provenance }, // (3)
      { store }
    );
  } catch (error) {
    unbound = (error as MemoryIngestError).code;
  }
  const all = await store.list("workspace");
  return { records: all.map((record) => `${record.workspaceId}: ${record.content}`), unbound };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
