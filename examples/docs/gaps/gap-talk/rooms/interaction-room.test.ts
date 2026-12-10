// The interaction room: each permission blocks exactly the deliveries it names, with its reason, and
// the floor passes to the next waiter when the holder leaves.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./interaction-room.ts";

export const EXPECTED = [
  "broadcast: 2 delivered, 0 blocked",
  "directed:  0 delivered, 1 blocked",
  "observer:  0 delivered, 2 blocked",
  "floor: support holds, customer waits",
  "support leaves: customer holds",
  "f1 customer -> support: delivered",
  "f1 customer -> supervisor: delivered",
  "f2 support -> supervisor: blocked recipient_cannot_be_addressed",
  "f3 supervisor -> customer: blocked sender_cannot_speak",
  "f3 supervisor -> support: blocked sender_cannot_speak"
];

test("permissions block deliveries with a reason and the floor is FIFO", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.asked.traces.length, 2, "a broadcast never reaches its sender");
  assert.deepEqual(result.queued, { holderId: "support", queue: ["customer"] });
  assert.deepEqual(result.afterLeave, { holderId: "customer", queue: [] });
  assert.deepEqual(result.log.map((entry) => entry.timestampMs), [5_000, 5_001, 5_002, 5_003, 5_004]);
});
