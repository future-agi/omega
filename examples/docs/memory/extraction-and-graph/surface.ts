// The deterministic passes behind every extraction: what the candidate pass finds in a sentence,
// and which relations the clause window will and will not claim.
import { extractMemoryGraph } from "@omega/memory";

const sentences = [
  "The billing service depends on the payment gateway for every settlement run.", // (1)
  "See https://acme.test/runbook and packages/core/src/retry.ts for `retry_budget`.", // (2)
  "The audit committee approved the budget.", // (3)
  "Vega Cluster uses Atlas Queue now.",
  "Vega Cluster stopped. It uses Atlas Queue now.", // (4)
  "Acme Holdings owns the Riverton Warehouse and leases it to Northbay Freight." // (5)
];

export async function main() {
  const lines: string[] = [];
  for (const sentence of sentences) {
    const { entities, relations } = extractMemoryGraph(sentence);
    lines.push(sentence);
    lines.push(`  entities: ${entities.map((e) => `${e.kind}:${e.name}`).join(", ")}`);
    const claims = relations.map((r) => `${r.subject} --${r.predicate}--> ${r.object}`);
    lines.push(`  relations: ${claims.join(", ") || "none"}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
