// A single opaque identifier turns the query into an exact lookup; the other tenant's record is not
// admitted; the exact lookup returns the one record that holds the identifier.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./pure-functions.ts";

test("the pure functions plan, admit and rank without a store", async (t) => {
  t.mock.method(console, "log", () => {});
  const { planned, admitted, results, plan } = await main();
  assert.deepEqual(planned, { text: "8f3ab29c04de17b5", retrieval: { mode: "exact" } });
  assert.equal(admitted.length, 2);
  assert.deepEqual(results.map((result) => result.record.content), [
    "Build 8f3ab29c04de17b5 failed on the arm64 runner."
  ]);
  assert.equal(plan?.strategy, "focused");
  assert.equal(plan?.selection, "auto");
});
