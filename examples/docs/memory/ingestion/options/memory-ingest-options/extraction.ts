// MemoryIngestOptions: `ontology` types the entities extraction finds in each chunk; `modelStage`
// adds a stage that proposes more. Without them, ingestion uses the default ontology and no model.
import {
  compileMemoryOntology,
  InMemoryMemoryStore,
  ingestMemoryDocument,
  type MemoryExtractionModelStage
} from "@omega/memory";

const contract = {
  id: "contract",
  text: "Kestrel Logistics renews the haulage contract in March.",
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: "file:///contract.txt", channel: "upload", actor: "legal" }
} as const;

const logistics = compileMemoryOntology({
  id: "acme-logistics", // (1)
  version: "1",
  entityTypes: [
    { id: "carrier", label: "Carrier", description: "A haulage company", patterns: ["logistics$"] }
  ],
  relationTypes: []
});

const glossary: MemoryExtractionModelStage = {
  id: "glossary", // (2)
  propose: async () => ({
    entities: [{ name: "haulage" }, { name: "Northbay Freight" }],
    relations: []
  })
};

const typeOf = async (store: InMemoryMemoryStore) => {
  const [record] = await store.list("workspace");
  type Extraction = { entities: { name: string; typeId: string }[] };
  const extraction = record?.metadata?.extraction as Extraction;
  return extraction.entities.map((entity) => `${entity.name}: ${entity.typeId}`);
};

export async function main() {
  const store = new InMemoryMemoryStore();
  const plain = await ingestMemoryDocument(contract, { store });
  const plainTypes = await typeOf(store);
  const custom = await ingestMemoryDocument(contract, { store, ontology: logistics });
  const customTypes = await typeOf(store);
  const withModel = await ingestMemoryDocument(contract, { store, modelStage: glossary }); // (3)
  return {
    ontologies: [plain.ontologyId, custom.ontologyId],
    types: [plainTypes, customTypes],
    stages: [plain.stages, withModel.stages]
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
