// nodeOf marks a message cross-node; restrict blocks with a reason and onDelivered never sees it; the
// injected clock and ids stamp every message; a sender or recipient joins the roster.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./input.ts";

test("the mesh bus input", async () => {
  const result = await main();
  assert.deepEqual(result.toPeer, { id: "msg-1", at: "2026-09-25T09:00:00.000Z", crossNode: true, nodeFrom: "research" });
  assert.equal(result.sameTeamCrossNode, false);
  assert.deepEqual(result.blocked, { blocked: true, reason: "external agent" });
  assert.deepEqual(result.delivered, ["msg-1", "msg-2"]);
  assert.deepEqual(result.roster, ["ana", "cy", "vendor-bot"]);
  assert.deepEqual(result.stats, { delivered: 2, blocked: 1, crossNode: 1, read: 0, unread: 2 });
});
