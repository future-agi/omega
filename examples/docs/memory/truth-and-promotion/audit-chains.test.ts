import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./audit-chains.ts";

test("both chains verify, and an edited or dropped decision breaks the decision log", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'event log: 2 events, chain {"ok":true,"checkedEvents":2}',
    'decision log: {"ok":true,"checked":2}, starts at the genesis hash: true',
    "edited verdict: content_hash_mismatch",
    "first entry dropped: non_contiguous_seq"
  ]);
});
