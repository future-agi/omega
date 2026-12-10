// MemoryExtractionModelInput: what a model stage's `propose` receives. This stage needs no model:
// it proposes the glossary terms that occur in the text and that the deterministic pass missed.
import {
  compileMemoryOntology,
  extractMemoryCascade,
  type MemoryExtractionModelInput,
  type MemoryExtractionModelStage
} from "@omega/memory";

const logistics = compileMemoryOntology({
  id: "logistics",
  version: "1",
  entityTypes: [{ id: "site", label: "Site", description: "A warehouse, yard or depot." }],
  relationTypes: []
});
const glossary = [
  { name: "cross-dock", typeId: "site" },
  { name: "north yard", typeId: "site" },
  { name: "cold store", typeId: "freezer" }
];

export const glossaryStage: MemoryExtractionModelStage = {
  id: "glossary-v1",
  async propose({ text, known, ontology }: MemoryExtractionModelInput) {
    const found = new Set(known.map((entity) => entity.normalizedName)); // (1)
    const entities = glossary
      .filter((term) => text.toLowerCase().includes(term.name)) // (2)
      .filter((term) => !found.has(term.name))
      .map((term) => (ontology.entityType(term.typeId) ? term : { name: term.name })); // (3)
    return { entities, relations: [] };
  }
};

export async function main() {
  const text = "Pallets leave the cross-dock at six and wait in north yard or cold store.";
  const options = { ontology: logistics, modelStage: glossaryStage };
  const { entities } = await extractMemoryCascade(text, options);
  return entities.map((entity) => `${entity.name}: ${entity.stage}, ${entity.typeId ?? "untyped"}`);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
