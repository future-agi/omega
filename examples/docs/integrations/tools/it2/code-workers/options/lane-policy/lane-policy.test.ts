// The lane policy copies the manifest's evidence contract, each input field overrides one value,
// and requiredEvidence adds to the three protocols every code-worker lane needs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lane-policy.ts";

test("lane policy fields override the manifest's contract", async (t) => {
  t.mock.method(console, "log", () => {});
  const { inherited, tightened } = await main();
  assert.equal(inherited.restCycleRequired, false, "copied from the manifest");
  assert.equal(tightened.restCycleRequired, true);
  assert.equal(tightened.releaseGate, "manual");
  assert.equal(tightened.maxConcurrentLanes, 2);
  assert.equal(inherited.maxConcurrentLanes, undefined);
  assert.deepEqual(tightened.requiredEvidence, [...inherited.requiredEvidence, "omega-worker-patch-capture/v0"]);
  assert.deepEqual(tightened.metadata, { owner: "platform" });
});
