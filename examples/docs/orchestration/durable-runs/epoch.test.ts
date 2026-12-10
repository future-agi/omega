// The second run of the same epoch replays both activities from the journal (no new side effects),
// re-runs the compute step, and returns the same results.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./epoch.ts";

test("re-running an epoch replays succeeded activities and re-runs compute steps", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first, again, effects } = await main();
  assert.equal(first.status, "succeeded");
  assert.deepEqual(first.steps.map((s) => s.replayed), [false, false, false]);
  assert.deepEqual(again.steps.map((s) => s.replayed), [true, true, false]);
  assert.equal(again.counts.replayed, 2);
  assert.equal(effects.length, 2, "each activity ran once");
  assert.deepEqual(again.steps.map((s) => s.result), first.steps.map((s) => s.result));
  assert.match(first.steps[1]!.idempotencyKey, /^dtsk-[0-9a-f]{24}$/);
  // The idempotency key hashes task, epoch and step ids, so it is the same on every run.
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "reserve ran, charge ran, receipt ran -> succeeded",
    "reserve replayed, charge replayed, receipt ran -> succeeded",
    "reserved 2 x MUG-01\ncharged 42 USD, key dtsk-6c8f…"
  ]);
});
