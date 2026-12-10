// A message on the bus reaches the reviewer's input; each member posts its result only to a member
// seated in another node with a lane still to run, and meshRoster limits who may be addressed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./mesh.ts";

test("meshBus delivers, and members post only to a member waiting in another node", async () => {
  const result = await main();
  const inbox = "Messages from peers across the society:\n- zed: The 2019 source was replaced in 2024.";
  assert.equal(result.nobodyWaiting.reviewInbox, inbox);
  assert.deepEqual(result.nobodyWaiting.sentToZed, []);
  assert.equal(result.nobodyWaiting.unread, 0);
  assert.equal(result.zedWaiting.reviewInbox, inbox);
  assert.deepEqual(result.zedWaiting.sentToZed, ["ana", "cy"]);
  assert.equal(result.zedWaiting.unread, 2);
  assert.deepEqual(result.rosterWithoutZed.sentToZed, []);
});
