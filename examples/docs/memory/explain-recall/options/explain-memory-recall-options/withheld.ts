// `records` and `maxWithheld`: which records the withheld report counts, and how many it itemizes.
import { InMemoryMemoryStore, explainMemoryRecall, type MemoryQuery } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, kind: "procedural", content: "Refund approval needs a manager." });
  for (const day of ["Monday", "Tuesday", "Wednesday"]) {
    await store.put({ ...acme, kind: "episodic", content: `A refund was approved on ${day}.` });
  }
  const query: MemoryQuery = {
    text: "refund approval",
    scopes: ["workspace"],
    workspaceId: "acme",
    kinds: ["procedural"] // (1)
  };

  const full = await explainMemoryRecall(store, query);
  const capped = await explainMemoryRecall(store, query, { maxWithheld: 1 }); // (2)
  const subset = await explainMemoryRecall(store, query, {
    records: (await store.list()).slice(0, 2) // (3)
  });
  for (const [label, explanation] of [["full", full], ["capped", capped], ["subset", subset]] as const) {
    console.log(`${label.padEnd(7)}counted ${explanation.storeRecordCount}, ` +
      `withheldByGate ${JSON.stringify(explanation.withheldByGate)}, itemized ${explanation.withheld.length}`);
  }
  return { full, capped, subset };
}

if (process.argv[1] === import.meta.filename) await main();
