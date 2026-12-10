/**
 * The governance held-out set: nine hand-built items, what each category tests, and which mechanism
 * an item needs. This prints the set; it runs no retrieval.
 */
import { HOLDOUT_ITEMS, holdoutDataset, holdoutForeignCorpus } from "@omega/memory/eval";

export async function main() {
  const dataset = holdoutDataset();
  const byCategory = new Map<string, { items: number; requires: Set<string> }>();
  for (const item of HOLDOUT_ITEMS) {
    const entry = byCategory.get(item.category) ?? { items: 0, requires: new Set<string>() };
    entry.items += 1;
    entry.requires.add(item.requires);
    byCategory.set(item.category, entry);
  }
  const { benchmarkId, split, corpus } = dataset;
  console.log(`${benchmarkId}/${split}: ${HOLDOUT_ITEMS.length} items, ${corpus.length} records`);
  for (const [category, entry] of byCategory) {
    const requires = [...entry.requires].join(", ");
    console.log(`  ${category}: ${entry.items} item(s), requires ${requires}`);
  }
  console.log(`  other-tenant decoys: ${holdoutForeignCorpus().length}`);
  return { dataset, byCategory };
}

if (process.argv[1] === import.meta.filename) await main();
