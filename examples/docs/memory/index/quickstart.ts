// The memory quickstart: store three records for one user, then recall the best matches. No model,
// no key and no network: recall is decided by code.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore(); // (1)
  const facts: [string, number][] = [
    ["Alice's favourite language is Rust.", 0.6],
    ["Alice's project deadline is March 15.", 0.9],
    ["Alice prefers dark mode in every editor.", 0.5]
  ];
  for (const [content, importance] of facts) {
    await store.put({ scope: "user", ownerId: "alice", content, tags: [], importance }); // (2)
  }

  const results = await store.search({
    text: "Which editor theme does Alice prefer?",
    scopes: ["user"],
    ownerId: "alice", // (3)
    limit: 3
  });
  for (const result of results) console.log(`${result.score.toFixed(2)} ${result.record.content}`);
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
