import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./hash-chain.ts";

test("edits and removals break the chain; reordering and a cut tail do not", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["intact: ok (4 events)"],
    ["edited: broken at seq 1 (content_hash_mismatch)"],
    ["removed: broken at seq 2 (non_contiguous_seq)"],
    ["reordered: ok (4 events)"],
    ["truncated: ok (3 events)"]
  ]);
});
