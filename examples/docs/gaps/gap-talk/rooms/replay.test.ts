// Deterministic replay covers the delivery log, which reads only the injected clock and id generator;
// the AgentMessage records returned by sendTo and broadcast do not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./replay.ts";

test("the same seed gives the same delivery log, not the same message ids", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "delivery logs identical: true",
    "deliveries: 5",
    "message ids identical:   false"
  ]);
  const entries = JSON.parse(first.log) as Array<{ deliveryId: string; timestampMs: number }>;
  assert.deepEqual(entries.map((entry) => entry.deliveryId), ["evt-2", "evt-4", "evt-5", "evt-7", "evt-8"]);
  assert.ok(first.messageIds.every((id) => id.startsWith("msg_")));
});
