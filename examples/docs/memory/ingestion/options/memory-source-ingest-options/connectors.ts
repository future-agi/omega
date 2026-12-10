// MemorySourceIngestOptions: `connectors` is the list a source is resolved against, in order. It
// replaces the default list; it does not add to it. The other fields are MemoryIngestOptions.
import {
  defaultMemoryConnectors,
  InMemoryMemoryStore,
  ingestMemorySource,
  MemoryIngestError,
  tabularConnector
} from "@omega/memory";

const prices = { uri: "file:///exports/prices-2026.csv", text: "plan,price\nBasic,10\nPro,30\n" };
const binding = { scope: "workspace", workspaceId: "acme" } as const;
const spec = { id: "prices", binding, actor: "ops" };

export async function main() {
  const store = new InMemoryMemoryStore();
  await ingestMemorySource(prices, spec, { store }); // (1)
  const byDefault = await labels(store);

  await ingestMemorySource(prices, spec, {
    store,
    connectors: [tabularConnector({ tableName: "price list" }), ...defaultMemoryConnectors()] // (2)
  });
  const configured = await labels(store);

  let replaced = "";
  try {
    const notes = { uri: "file:///exports/notes.md", text: "# Notes\n\nPrices change in May." };
    await ingestMemorySource(notes, { ...spec, id: "notes" }, {
      store,
      connectors: [tabularConnector()] // (3)
    });
  } catch (error) {
    replaced = `${(error as MemoryIngestError).code}: ${(error as Error).message.split(". ")[1]}`;
  }
  return { byDefault, configured, replaced };
}

async function labels(store: InMemoryMemoryStore) {
  const records = await store.list("workspace");
  return records.map((record) => {
    const ingest = record.metadata?.ingest as { sourceUnit: { label: string } };
    return ingest.sourceUnit.label;
  });
}

if (process.argv[1] === import.meta.filename) console.log(await main());
