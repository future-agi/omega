// The run's timeoutMs wins over the profile's; an aborted signal cancels; the chunk callbacks see the
// output as it is printed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./control.ts";

test("timeout, cancel and streaming", async () => {
  const result = await main();
  assert.deepEqual(result.timedOut, { status: "timed_out", timeoutMs: 200 });
  assert.equal(result.cancelled, "cancelled");
  assert.deepEqual(result.streamed, { status: "succeeded", stdout: "step 1 step 2", stderr: "warn: slow disk" });
});
