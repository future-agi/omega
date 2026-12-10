// Off: the engineer record sits last. On: it is spliced behind the record it completes, rank 1 does
// not move, and the result says which query word it adds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./join-completion.ts";

test("joinCompletion splices the completing record behind its anchor", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  const off = ranked["joinCompletion: false"]!;
  const on = ranked["joinCompletion: true"]!;
  assert.match(off.at(-1)!, /Priya is the engineer/);
  assert.equal(on[0], off[0]);
  assert.match(on[0]!, /owned by the Payments team/);
  assert.match(on[1]!, /^2\.70  Priya is the engineer for Payments this week\.  \(adds engineer\)$/);
  assert.equal(on.length, off.length);
});
