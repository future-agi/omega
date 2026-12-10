// The backend is asked only about the two acme records; its vectors make the paraphrase rank first,
// the other tenant's record never reaches it, and the store advertises vector search.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./vector-source.ts";

test("a vector source serves the embedding leg for admitted records only", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests, results, vectorSearch, globexId } = await main();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.recordIds.length, 2);
  assert.ok(!requests[0]!.recordIds.includes(globexId));
  assert.deepEqual(results.map((result) => result.record.content), [
    "Money back requests go to the finance lead.",
    "Refund approval needs a manager."
  ]);
  assert.equal(vectorSearch, true);
});
