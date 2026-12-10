// 2 · Memory — the store on its own, with no agent in the loop.
//   node docs/developer-guide/examples/02-memory-store-and-recall.mjs
import { strict as assert } from "node:assert";
import { InMemoryMemoryStore, createMemoryRecord } from "@omega/core";

// `lexical: true` turns on BM25 (rarer shared words count more). Recall still matches WORDS, not meaning.
const store = new InMemoryMemoryStore({ lexical: true });
const own = { scope: "user", ownerId: "alice", tags: [], importance: 0.5 };
await store.put(createMemoryRecord({ content: "The user's favorite language is Rust", ...own }));
await store.put(createMemoryRecord({ content: "The project deadline is March 15, 2027", ...own }));
await store.put(createMemoryRecord({ content: "Alice prefers dark mode in all editors", ...own }));

const results = await store.search({ text: "What does Alice like?", scopes: ["user"], ownerId: "alice", limit: 3 });
for (const r of results) console.log(`[${r.score.toFixed(4)}] ${r.record.content}`);
console.log("RESULT_COUNT", results.length);
// Only the record that shares a word ("Alice") with the question comes back. "favorite language" is
// what a person would call a thing Alice likes; keyword recall cannot know that.
assert.deepEqual(results.map((r) => r.record.content), ["Alice prefers dark mode in all editors"]);

// User scope fails closed: without the owner's id, or with someone else's, the query gets nothing.
const noOwner = await store.search({ text: "Alice", scopes: ["user"], limit: 3 });
const bob = await store.search({ text: "Alice", scopes: ["user"], ownerId: "bob", limit: 3 });
assert.equal(noOwner.length, 0);
assert.equal(bob.length, 0);
console.log("no ownerId ->", noOwner.length, "results | ownerId bob ->", bob.length, "results");
