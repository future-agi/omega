// The mesh bus delivers ana's note to cy across nodes, blocks and logs the message to the restricted
// agent, and renders cy's inbox for its next prompt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./mesh-bus.ts";

test("one delivered cross-node message, one blocked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const bus = await main();
  assert.deepEqual(bus.stats(), { delivered: 1, blocked: 1, crossNode: 1, read: 0, unread: 1 });
  const blocked = bus.log().find((message) => message.blocked);
  assert.equal(blocked?.blockedReason, "no internal notes");
  assert.deepEqual(bus.inbox("vendor-bot"), []);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'stats: {"delivered":1,"blocked":1,"crossNode":1,"read":0,"unread":1}',
    "Messages from peers across the society:\n- ana (other team): Source 2 is from 2019; check it is still current."
  ]);
});
