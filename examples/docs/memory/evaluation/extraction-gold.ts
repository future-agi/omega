/**
 * Score an extractor against a closed gold item: every entity a careful reader would name is
 * listed, and anything else the extractor emits is a false positive.
 */
import {
  EXTRACTION_GOLD_ID,
  EXTRACTION_GOLD_ITEMS,
  EXTRACTION_SYSTEMS,
  scoreExtraction
} from "@omega/memory/eval";

export async function main() {
  const report = await scoreExtraction(EXTRACTION_SYSTEMS.surface.extract, {
    extractorId: "surface",
    items: [
      {
        id: "docs-1",
        text: "Harriet Okonjo chairs the disclosure committee at Kestrel Logistics.",
        entities: ["harriet okonjo", "disclosure committee", "kestrel logistics"],
        relations: [],
        probes: "a lowercase institutional phrase next to two proper names"
      }
    ]
  });
  const [item] = report.perItem;
  console.log(`gold set ${EXTRACTION_GOLD_ID}: ${EXTRACTION_GOLD_ITEMS.length} items`);
  console.log(`found: ${item!.entitiesFound.join(", ")}`);
  console.log(`missed: ${item!.entitiesMissed.join(", ") || "none"}`);
  console.log(`spurious: ${item!.entitiesSpurious.join(", ") || "none"}`);
  const { precision, recall } = report.entities;
  console.log(`entity P ${precision.toFixed(4)} R ${recall.toFixed(4)}`);
  return report;
}

if (process.argv[1] === import.meta.filename) await main();
