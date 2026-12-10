// The smallest room: an addressed message reaches only its addressee, a broadcast reaches everyone
// but the sender, and the injected clock and id generator make the delivery log the same every run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest.ts";

export const EXPECTED = [
  'coder got {"task":"add the /health route"} from planner',
  'coder got {"note":"standup ends at 10:15"} from planner',
  'tester got {"note":"standup ends at 10:15"} from planner',
  "d2 planner -> coder: delivered",
  "d4 planner -> coder: delivered",
  "d5 planner -> tester: delivered"
];

test("addressed and broadcast messages reach the right members, in a stable log", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { inbox, log: deliveries } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(inbox.filter((line) => line.startsWith("tester")).length, 1, "the addressed message skipped the tester");
  assert.ok(deliveries.every((entry) => entry.fromId !== entry.toId), "a broadcast never echoes to the sender");
  assert.deepEqual(deliveries.map((entry) => entry.frameId), ["d1", "d3", "d3"], "one frame per send, one delivery per recipient");
  assert.deepEqual(deliveries.map((entry) => entry.timestampMs), [1_001, 1_003, 1_004]);
});
