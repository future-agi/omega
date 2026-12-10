// Relation conformance in the cascade: one claim the ontology confirms, one it refuses and demotes
// to a co-occurrence, and one it cannot judge because an endpoint has no type.
import { extractMemoryCascade } from "@omega/memory";
import { trials } from "./trials-ontology.ts";

const text =
  "ZX-4410 requires the Placebo Arm. " + // (1)
  "Kestrel requires the Placebo Arm. " + // (2)
  "ZX-4410 requires the dosing schedule."; // (3)

export async function main() {
  const result = await extractMemoryCascade(text, { ontology: trials });
  for (const relation of result.relations) {
    const claimed = relation.claimedPredicate ? ` (claimed ${relation.claimedPredicate})` : "";
    const line = `${relation.subjectId} --${relation.predicate}--> ${relation.objectId}${claimed}`;
    console.log(`${relation.conformance}: ${line}, confidence ${relation.confidence}`);
  }
  const { relationsClaimed, relationsAdmitted, relationsDemoted, relationsUnverified } =
    result.stats;
  const counts = { relationsClaimed, relationsAdmitted, relationsDemoted, relationsUnverified };
  console.log(JSON.stringify(counts)); // (4)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
