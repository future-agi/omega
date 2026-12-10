// What a compiled ontology does: types a mention from declared evidence and says what matched, and
// judges a relation against its domain and range with one of three outcomes.
import { defaultMemoryOntology } from "@omega/memory";
import { trials } from "./trials-ontology.ts";

export async function main() {
  const typed = (name: string) => {
    const mine = trials.typeMention({ name, kind: "proper" }); // (1)
    const generic = defaultMemoryOntology().typeMention({ name, kind: "proper" });
    return `${name}: ${mine.typeId} (${mine.evidence}) vs default ${generic.typeId ?? "untyped"}`;
  };
  return {
    types: ["ZX-4410", "Placebo Arm", "Kestrel"].map(typed),
    verdicts: {
      verified: trials.admitsRelation("compound", "requires", "cohort").ok, // (2)
      refused: trials.admitsRelation("cohort", "requires", "cohort").violation,
      unverified: trials.admitsRelation("compound", "requires", undefined).unverified,
      unknown: trials.admitsRelation("compound", "sponsors", "cohort").violation
    },
    hierarchy: trials.isA("compound", "thing") // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
