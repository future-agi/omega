// Extract entities and relations from one sentence, with no model: every entity says which stage
// found it and why it has its type, and every relation says whether the ontology confirmed it.
import { extractMemoryCascade } from "@omega/memory";

export async function main() {
  const text = "Vega Cluster (VC) runs the nightly ETL job, which feeds the pricing model.";
  const result = await extractMemoryCascade(text); // (1)

  for (const entity of result.entities) {
    const evidence = entity.typeEvidence ?? "none";
    const why = evidence === "cue" ? `cue "${entity.typeMatched}"` : evidence;
    const aliases = entity.aliases.length > 0 ? ` aliases=${entity.aliases.join(",")}` : "";
    console.log(`${entity.name} [${entity.kind}] -> ${entity.typeId} by ${why}${aliases}`); // (2)
  }
  for (const relation of result.relations) {
    const { subjectId, predicate, objectId, conformance } = relation;
    console.log(`${subjectId} --${predicate}--> ${objectId} (${conformance})`); // (3)
  }
  console.log(`ontology: ${result.ontologyId}@${result.ontologyVersion}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
