// The shared store returns only acme's records, with scores identical to an acme-only store. Both
// legs really ran: BM25 counted acme's 6 records as its corpus, not the store's 9, and the graph
// reached a record through a shared entity.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./influence.ts";

test("a neighbour tenant changes neither the results nor their scores", async (t) => {
  t.mock.method(console, "log", () => {});
  const { isolated, shared } = await main();
  assert.deepEqual(shared, isolated);
  assert.ok(shared.every((row) => !/Mondays|standup|cancelled/.test(row)), "no globex record is returned");
  assert.ok(shared.some((row) => row.includes("bm25-corpus=6 ")), "the BM25 leg ran over acme's 6 records");
  assert.ok(shared.every((row) => !row.includes("bm25-corpus=9")), "never over the whole store");
  assert.ok(shared.some((row) => /via=ent:/.test(row) && row.includes("bm25-corpus=- ")), "the graph leg reached a record");
});
