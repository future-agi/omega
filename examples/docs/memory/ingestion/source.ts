// Ingest a file through its connector: the CSV becomes one record per row, and each record says
// which row of which file it came from.
import { readFile } from "node:fs/promises";
import { InMemoryMemoryStore, ingestMemorySource } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const bytes = await readFile(new URL("./fixtures/vendors.csv", import.meta.url));

  const receipt = await ingestMemorySource(
    { uri: "file:///data/vendors.csv", bytes, filename: "vendors.csv" }, // (1)
    { id: "vendors", binding: { scope: "workspace", workspaceId: "acme" }, actor: "ops" }, // (2)
    { store }
  );
  const { connectorId, segmentCount, droppedCount } = receipt;
  console.log(`${connectorId}: ${segmentCount} rows, ${droppedCount} dropped`);

  const [hit] = await store.search({
    text: "Ebro Fibres annual value",
    scopes: ["workspace"],
    workspaceId: "acme"
  });
  type Ingest = { sourceUri: string; sourceUnit: { label: string } };
  const ingest = hit?.record.metadata?.ingest as Ingest;
  console.log(hit?.record.content.replaceAll("\n", " | ")); // (3)
  console.log(`from ${ingest.sourceUri}, ${ingest.sourceUnit.label}`);
  return receipt;
}

if (process.argv[1] === import.meta.filename) await main();
