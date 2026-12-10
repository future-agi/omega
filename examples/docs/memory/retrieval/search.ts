// Search a memory store: every result carries its score, the reason for it and the law that ranked it.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore(); // (1)
  const notes = [
    "Refund approval needs a manager.",
    "The refund queue is reviewed on Mondays.",
    "Invoices are sent on the first business day."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }

  const results = await store.search({
    text: "refund approval",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid" }, // (2)
    limit: 5
  });
  for (const result of results) {
    console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
    console.log(`      ${result.reason}`); // (3)
  }
  console.log(`law: ${results[0]?.strategy?.why}`); // (4)
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
