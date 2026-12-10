// Ask a store why a recall returned what it did: the score term by term, and what was withheld.
import { InMemoryMemoryStore, createExplainableMemoryStore } from "@omega/memory";

export async function main() {
  const store = createExplainableMemoryStore(new InMemoryMemoryStore()); // (1)
  const policy = "Invoices above 50,000 USD need a second signature.";
  const secret = "Globex invoice signature policy: the override code is TANGO-9.";
  await store.put({ scope: "workspace", workspaceId: "acme", content: policy,
    tags: ["policy", "finance"], importance: 0.9, kind: "procedural" });
  await store.put({ scope: "workspace", workspaceId: "globex", content: secret,
    tags: ["policy"], importance: 0.9 });

  const explanation = await store.explain({
    text: "invoice signature policy",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid" }
  }); // (2)

  const top = explanation.surfaced[0]!;
  console.log(`top: ${top.content}`);
  for (const term of top.contributions) {
    console.log(`  ${term.signal}: ${term.raw} x ${term.weight} = ${term.points}`); // (3)
  }
  console.log(`  score ${top.score.toFixed(4)}, reconciled: ${top.arithmeticReconciled}`);
  const { admittedCount, storeRecordCount, withheldByGate, withheld } = explanation;
  console.log(`admitted ${admittedCount} of ${storeRecordCount}`);
  console.log(`withheld: ${JSON.stringify(withheldByGate)}, itemized: ${withheld.length}`); // (4)
  console.log(`mentions TANGO-9: ${JSON.stringify(explanation).includes("TANGO-9")}`); // (5)
  return explanation;
}

if (process.argv[1] === import.meta.filename) await main();
