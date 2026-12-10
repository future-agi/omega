// Two read-only lanes run side by side; a mutating lane serializes a shared workspace unless the host
// declares read-only lanes; the gate admits one delegation per task and the same call again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./admission.ts";

test("fan-out admission, workspace isolation and the durable gate", async () => {
  const result = await main();
  assert.equal(result.readOnly, "fan_out (accepted), concurrency 2");
  assert.equal(result.mutatingShared, "fan_out (accepted), concurrency 1");
  assert.equal(result.mutatingReadOnlyHost, "fan_out (accepted), concurrency 2");
  assert.equal(result.gateFirstCall, "fan_out (accepted), concurrency 2");
  assert.equal(result.gateOtherCall, "rejected (delegation-limit), concurrency 0");
  assert.equal(result.gateSameCallAgain, "fan_out (accepted), concurrency 2");
  assert.equal(result.gateNoCallId, "rejected (missing-delegation-identity), concurrency 0");
  assert.equal(result.storedId, "society-call-<hash>");
});
