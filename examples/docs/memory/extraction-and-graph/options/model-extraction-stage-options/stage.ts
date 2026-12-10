// ModelExtractionStageOptions: the single-shot model stage, one call that proposes entities, types
// and relations together. It uses the same `complete` as the three passes.
import { createModelExtractionStage, extractMemoryCascade } from "@omega/memory";
import { complete } from "../../model-passes.ts";
import { trials } from "../../trials-ontology.ts";

const text =
  "Patients in the placebo group received ZX-4410 twice daily, the steering board reported.";

export async function main() {
  const modelStage = createModelExtractionStage({
    id: "gpt-4o-mini", // (1)
    complete, // (2)
    maxEntities: 5 // (3)
  });
  const result = await extractMemoryCascade(text, { ontology: trials, modelStage });
  const board = result.entities.find((entity) => entity.name === "steering board");
  return {
    board: `${board?.typeId} (${board?.typeEvidence}), confidence ${board?.confidence}`, // (4)
    relations: result.relations.map((r) => `${r.predicate}: ${r.stage}, ${r.confidence}`),
    rejectedUngrounded: result.stats.modelRejectedUngrounded,
    passFallbacks: result.stats.passFallbacks
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
