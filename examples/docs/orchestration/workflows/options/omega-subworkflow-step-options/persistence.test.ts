// A stateless child keeps no checkpoint: the retry runs its first step again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./persistence.ts";

test("a stateless child starts over on retry and keeps no checkpoint", async () => {
  const { status, calls, checkpointKept } = await main();
  assert.equal(status, "succeeded");
  assert.deepEqual(calls, { quote: 2, charge: 2 });
  assert.equal(checkpointKept, false);
});
