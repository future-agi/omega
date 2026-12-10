// timeoutMs: the policy's limit applies; a shorter command limit wins; a command limit of 0 means
// no limit, so the 1.5 s sleep outlives the policy's 1 s and still finishes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./timeout.ts";

test("the shorter of the two limits applies, and 0 on the command turns it off", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "policy 1000 ms, sleeps 5 s  timedOut=true limit=1000",
    "own 300 ms, sleeps 5 s      timedOut=true limit=300",
    "own 0, sleeps 1.5 s         timedOut=false limit=0"
  ]);
});
