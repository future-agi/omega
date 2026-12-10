// Two ways an ontology loses typed edges. A relation id nothing produces demotes every claim; an
// ontology without `co_occurs_with` cannot hold the demoted edge, so the claim is dropped and counted.
import { compileMemoryOntology, extractMemoryCascade } from "@omega/memory";
import { TRIALS } from "./trials-ontology.ts";

const text = "ZX-4410 requires the Placebo Arm.";
const administeredTo = {
  id: "administered_to",
  label: "Administered to",
  description: "A compound given to a cohort.",
  domain: ["compound"],
  range: ["cohort"]
};
const fallback = TRIALS.relationTypes[0]!; // co_occurs_with

export async function main() {
  const renamed = compileMemoryOntology({
    ...TRIALS,
    id: "renamed",
    relationTypes: [fallback, administeredTo] // (1)
  });
  const bare = compileMemoryOntology({
    ...TRIALS,
    id: "bare",
    relationTypes: [administeredTo] // (2)
  });

  const edges = async (ontology: typeof renamed) =>
    (await extractMemoryCascade(text, { ontology })).relations.map(
      (r) => `${r.predicate} (${r.conformance}, claimed ${r.claimedPredicate})`
    );
  return {
    renamed: await edges(renamed),
    bare: await edges(bare),
    bareDropped: (await extractMemoryCascade(text, { ontology: bare })).stats.relationsDropped // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
